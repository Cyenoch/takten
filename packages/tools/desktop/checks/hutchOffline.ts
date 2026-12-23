// Plan check S1: one verified online setup, then builds without a network.
import { homedir } from "node:os";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { BunRuntime } from "@effect/platform-bun";
import { Duration, Effect, FileSystem } from "effect";

import { CACHE } from "../src/toolchain/cache";
import type { DesktopApp } from "../src/toolchain/config";
import { unpackDevkit } from "../src/toolchain/devkit";
import { toolchain, VERSIONS } from "../src/toolchain/digests";
import { digestFolder, expectFiles } from "@takten/tools-host/fileDigests";
import {
  build,
  hutchHome,
  installed,
  personalFiles,
  runSealed,
  setup,
  verifyHome,
} from "../src/toolchain/hutch";
import {
  buildCheckApp,
  checkFolder,
  CheckError,
  expectThat,
  passed,
  runProgram,
  services,
} from "./support";

const tools = fileURLToPath(new URL("../../", import.meta.url));
const launcher = fileURLToPath(new URL("../src/toolchain/offline.ts", import.meta.url));

export interface TestCaseId {
  readonly file: string | null;
  readonly suitePath: readonly string[];
  readonly name: string;
  readonly occurrence: number;
}

export const testCaseKey = (id: TestCaseId): string =>
  JSON.stringify([id.file, id.suitePath, id.name, id.occurrence]);

export const formatTestCaseId = ({ file, suitePath, name, occurrence }: TestCaseId): string => {
  const location = file ?? "<unknown>";
  const path = suitePath.length > 0 ? `${suitePath.join(" > ")} > ${name}` : name;
  return occurrence === 1 ? `${location} :: ${path}` : `${location} :: ${path} [#${occurrence}]`;
};

export interface ToolTestRun {
  readonly total: number;
  readonly pass: number;
  readonly fail: number;
  readonly skipped: number;
  readonly exitCode: number;
  readonly failing: ReadonlyMap<string, TestCaseId>;
}

export interface ToolRunEvaluation {
  readonly ok: boolean;
  readonly problems: readonly string[];
  readonly ours: ToolTestRun;
  readonly theirs: ToolTestRun;
}

const XML_ENTITIES: Record<string, string> = {
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  amp: "&",
};

const unescapeXml = (text: string): string =>
  text.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(lt|gt|quot|apos|amp));/g, (match, hex, dec, name) => {
    if (hex !== undefined) return String.fromCodePoint(Number.parseInt(hex, 16));
    if (dec !== undefined) return String.fromCodePoint(Number.parseInt(dec, 10));
    return XML_ENTITIES[name as string] ?? match;
  });

const parseAttributes = (raw: string): Record<string, string> => {
  const attrs: Record<string, string> = {};
  for (const [, key, value] of raw.matchAll(/(\w+)="([^"]*)"/g)) {
    attrs[key!] = unescapeXml(value!);
  }
  return attrs;
};

const parseNonNegativeInt = (raw: string | undefined, fallback?: number): number | undefined => {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
};

const XML_TOKEN =
  /<testsuite\b([^>]*?)(\/?)>|<\/testsuite>|<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;

/**
 * Parses Bun's JUnit report as the single source of truth with collision-free structured test identities,
 * enforcing consistency between the process exit code and JUnit failures/errors.
 */
export const parseToolTestRun = Effect.fn("parseToolTestRun")(function* (input: {
  readonly bun: string;
  readonly exitCode: number;
  readonly junitXml: string;
  readonly baseDir: string;
  readonly output?: string;
}): Effect.fn.Return<ToolTestRun, CheckError> {
  const { bun, exitCode, junitXml, baseDir, output = "" } = input;
  const suiteMatch = /<testsuites\b([^>]*)>/.exec(junitXml);
  if (!suiteMatch) {
    const tail = output ? `:\n${output.slice(-2000)}` : "";
    return yield* new CheckError({
      problem: `${bun} test produced no JUnit <testsuites> element (exit code ${exitCode})${tail}`,
    });
  }
  const suiteAttrs = parseAttributes(suiteMatch[1]!);
  const suiteTotal = parseNonNegativeInt(suiteAttrs.tests);
  const suiteFailures = parseNonNegativeInt(suiteAttrs.failures);
  const suiteErrors = parseNonNegativeInt(suiteAttrs.errors, 0);
  const suiteSkipped = parseNonNegativeInt(suiteAttrs.skipped, 0);
  if (
    suiteTotal === undefined ||
    suiteFailures === undefined ||
    suiteErrors === undefined ||
    suiteSkipped === undefined ||
    suiteFailures + suiteErrors + suiteSkipped > suiteTotal
  ) {
    return yield* new CheckError({
      problem: `${bun} test JUnit report has invalid counts: ${suiteMatch[0]}`,
    });
  }

  const suiteStack: { readonly name: string; readonly isFile: boolean }[] = [];
  const seen = new Map<string, number>();
  const failing = new Map<string, TestCaseId>();
  let testcaseCount = 0;
  let skippedCount = 0;

  for (const match of junitXml.matchAll(XML_TOKEN)) {
    const [token, suiteAttrText, selfClosing, caseAttrText, caseBody] = match;
    if (token === "</testsuite>") {
      suiteStack.pop();
      continue;
    }
    if (suiteAttrText !== undefined) {
      if (selfClosing !== "/") {
        const attrs = parseAttributes(suiteAttrText);
        const isFile =
          suiteStack.length === 0 && attrs.file !== undefined && attrs.name === attrs.file;
        suiteStack.push({ name: attrs.name ?? "", isFile });
      }
      continue;
    }
    testcaseCount++;
    const attrs = parseAttributes(caseAttrText!);
    const file = attrs.file !== undefined ? relative(baseDir, attrs.file) : null;
    const nestedSuites = suiteStack.filter((entry) => !entry.isFile).map((entry) => entry.name);
    const suitePath =
      nestedSuites.length > 0 ? nestedSuites : attrs.classname ? [attrs.classname] : [];
    const name = attrs.name ?? "";
    const baseKey = JSON.stringify([file, suitePath, name]);
    const occurrence = (seen.get(baseKey) ?? 0) + 1;
    seen.set(baseKey, occurrence);
    const id: TestCaseId = { file, suitePath, name, occurrence };
    if (caseBody !== undefined && /<(?:failure|error)\b/.test(caseBody)) {
      failing.set(testCaseKey(id), id);
    } else if (caseBody !== undefined && /<skipped\b/.test(caseBody)) {
      skippedCount++;
    }
  }

  const expectedFailures = suiteFailures + suiteErrors;
  if (testcaseCount !== suiteTotal) {
    return yield* new CheckError({
      problem: `${bun} test JUnit count mismatch: found ${testcaseCount} <testcase> entries, <testsuites> declared tests=${suiteTotal}`,
    });
  }
  if (failing.size !== expectedFailures) {
    return yield* new CheckError({
      problem: `${bun} test JUnit had unattributed failures or errors: exitCode=${exitCode}, failures=${suiteFailures}, errors=${suiteErrors}, failing testcases=${failing.size}`,
    });
  }
  if (suiteAttrs.skipped !== undefined && skippedCount !== suiteSkipped) {
    return yield* new CheckError({
      problem: `${bun} test JUnit skipped mismatch: found ${skippedCount} <skipped> testcases, <testsuites> declared skipped=${suiteSkipped}`,
    });
  }
  const cleanExit = exitCode === 0;
  const cleanReport = expectedFailures === 0 && failing.size === 0;
  if (cleanExit !== cleanReport) {
    const tail = output ? `\n${output.slice(-2000)}` : "";
    return yield* new CheckError({
      problem: `${bun} test exit code ${exitCode} disagrees with its JUnit report (tests=${suiteTotal}, failures=${suiteFailures}, errors=${suiteErrors})${tail}`,
    });
  }
  return {
    total: suiteTotal,
    pass: suiteTotal - expectedFailures - suiteSkipped,
    fail: expectedFailures,
    skipped: suiteSkipped,
    exitCode,
    failing,
  };
});

/**
 * Step 8 gate: both Bun versions must run the tools suite completely clean (exit 0, JUnit zero failures/errors)
 * with matching positive test counts. Any failure or non-zero exit fails the gate with its JUnit cases listed.
 */
export function evaluateToolRuns(ours: ToolTestRun, theirs: ToolTestRun): ToolRunEvaluation {
  const problems: string[] = [];
  if (ours.total <= 0) problems.push(`Bun ${Bun.version} ran 0 tests`);
  if (theirs.total <= 0) problems.push(`Bun ${VERSIONS.bun} ran 0 tests`);
  if (ours.total !== theirs.total) {
    problems.push(
      `test count mismatch: Bun ${Bun.version} ran ${ours.total}, Bun ${VERSIONS.bun} ran ${theirs.total}`,
    );
  }
  if (ours.exitCode !== 0 || ours.fail > 0 || ours.failing.size > 0) {
    const cases = [...ours.failing.values()].map(formatTestCaseId).join(", ") || "none";
    problems.push(
      `Bun ${Bun.version} failed (exit ${ours.exitCode}, ${ours.fail} failing): ${cases}`,
    );
  }
  if (theirs.exitCode !== 0 || theirs.fail > 0 || theirs.failing.size > 0) {
    const cases = [...theirs.failing.values()].map(formatTestCaseId).join(", ") || "none";
    problems.push(
      `Bun ${VERSIONS.bun} failed (exit ${theirs.exitCode}, ${theirs.fail} failing): ${cases}`,
    );
  }
  return { ok: problems.length === 0, problems, ours, theirs };
}

/** Runs `bun test` on `target`, capturing JUnit XML and process exit code. */
export const runToolTests = Effect.fn("runToolTests")(function* (
  bun: string,
  target: string,
  reportFile: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const baseDir = yield* fs.realPath(target);
  const { exitCode, output } = yield* runProgram(bun, [
    "test",
    "--reporter=junit",
    `--reporter-outfile=${reportFile}`,
    baseDir,
  ]);
  const junitXml = (yield* fs.exists(reportFile)) ? yield* fs.readFileString(reportFile) : "";
  return yield* parseToolTestRun({ bun, exitCode, output, junitXml, baseDir });
});

const testTools = (bun: string, reportFile: string) => runToolTests(bun, tools, reportFile);

const seconds = (duration: Duration.Duration) => `${Duration.toSeconds(duration).toFixed(1)} s`;

const check = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const recorded = yield* toolchain;
  const cache = yield* checkFolder;
  const home = hutchHome(cache, recorded);
  const before = yield* personalFiles;

  // A cache of its own, so that the online setup really happens.
  const [online] = yield* Effect.timed(setup(cache));
  yield* passed(`an online setup installed the recorded core and Bun in ${seconds(online)}`);

  const reachable = yield* runProgram(process.execPath, [launcher, "/bin/echo", "RAN"]);
  yield* expectThat(
    "without a network denial nothing is run",
    reachable.exitCode !== 0 && !reachable.output.includes("RAN"),
    reachable,
  );

  yield* unpackDevkit(CACHE);
  const expectedApi = yield* digestFolder(`${CACHE}/api`);
  const inspectedHomes: string[] = [];

  for (const env of ["dev", "stable"] as const) {
    const project = `${cache}/${env}`;
    let sdkFileCount = 0;
    const [built, { program }] = yield* Effect.timed(
      buildCheckApp({
        name: "quits",
        env,
        project,
        cache,
        inspect: (sandbox) =>
          Effect.gen(function* () {
            yield* expectThat(
              `${env}: per-build HUTCH_HOME is a private copy separate from the cached home`,
              resolve(sandbox.home) !== resolve(home),
              { sandboxHome: sandbox.home, cachedHome: home },
            );
            yield* verifyHome(sandbox.home, cache);
            inspectedHomes.push(sandbox.home);
            const api = yield* digestFolder(`${sandbox.project}/.hutch/devkit/api`);
            yield* expectFiles(`${sandbox.project}/.hutch/devkit/api`, api, expectedApi);
            sdkFileCount = api.size;
          }),
      }),
    );
    yield* passed(
      `${env}: per-build HUTCH_HOME and its ${sdkFileCount} SDK files matched recorded digests before sandbox disposal`,
    );
    const [ran, result] = yield* Effect.timed(runProgram(program));
    yield* expectThat(
      `${env}: ready ${seconds(built)} after an offline build began, started and quit in ${seconds(ran)}`,
      result.exitCode === 0 &&
        result.output.includes(`STARTED with Bun ${VERSIONS.bun}`) &&
        result.output.includes("RELEASED"),
      result,
    );
    if (env === "stable" && process.platform === "darwin") {
      const bundle = program.slice(0, program.indexOf(".app/") + 4);
      const valid = yield* runProgram("codesign", ["--verify", "--deep", "--strict", bundle]);
      const shown = yield* runProgram("codesign", ["-dv", bundle]);
      yield* expectThat(
        "stable: the whole bundle has an ad-hoc signature",
        valid.exitCode === 0 && shown.output.includes("Signature=adhoc"),
        [valid, shown],
      );
    }
  }
  yield* expectThat(
    "both per-build HUTCH_HOME copies were verified and discarded",
    inspectedHomes.length === 2 &&
      (yield* Effect.forEach(inspectedHomes, (dir) => fs.exists(dir))).every((exists) => !exists),
    inspectedHomes,
  );

  const setupEnvFolder = `${cache}/setup-environment`;
  // Outside node_modules/, because Bun refuses to run build-time macros from under node_modules/.
  const envProject = yield* fs.makeTempDirectoryScoped({ prefix: "takten-desktop-env-" });
  const preloadMarker = `${envProject}/preload-ran`;
  const envApp: DesktopApp = {
    kind: "game",
    name: "check-env",
    identifier: `dev.takten.check.env-${crypto.randomUUID()}`,
    version: "0.0.1",
    entry: "main.ts",
  };
  yield* fs.makeDirectory(setupEnvFolder);
  yield* fs.writeFileString(
    `${envProject}/preload.js`,
    `require("node:fs").writeFileSync(${JSON.stringify(preloadMarker)}, "yes"); process.env.FROM_PRELOAD = "1";\n`,
  );
  yield* fs.writeFileString(`${envProject}/bunfig.toml`, 'preload = ["./preload.js"]\n');
  yield* fs.writeFileString(
    `${envProject}/.env`,
    "FROM_DOTENV=1\nHUTCH_FROM_DOTENV=1\nDASH_FROM_DOTENV=1\nELECTROBUN_FROM_DOTENV=1\n",
  );
  yield* fs.writeFileString(`${envProject}/.env.local`, "FROM_DOTENV_LOCAL=1\n");
  yield* fs.writeFileString(
    `${envProject}/envMacro.ts`,
    'export function helperEnv() { return "__HELPER_ENV_START__" + Buffer.from(JSON.stringify(process.env)).toString("base64") + "__HELPER_ENV_END__"; }\n',
  );
  yield* fs.writeFileString(
    `${envProject}/main.ts`,
    'import { helperEnv } from "./envMacro.ts" with { type: "macro" };\nconsole.log(helperEnv());\n',
  );

  const injectedKeys = ["HUTCH_TEST", "DASH_TEST", "ELECTROBUN_TEST", "EXTRA_SECRET", "HUTCH_HOME"];
  const previousEnv = new Map(injectedKeys.map((key) => [key, process.env[key]]));
  yield* Effect.gen(function* () {
    Object.assign(process.env, {
      HUTCH_TEST: "1",
      DASH_TEST: "1",
      ELECTROBUN_TEST: "1",
      EXTRA_SECRET: "1",
      HUTCH_HOME: "/wrong",
    });

    // Check setup (network allowed) env allowlist.
    const print = [
      process.execPath,
      "-e",
      'await Bun.write("variables.json", JSON.stringify(process.env));',
    ] as const;
    yield* runSealed(print, { cwd: setupEnvFolder, home, network: "allowed" });
    const setupActual = JSON.parse(
      yield* fs.readFileString(`${setupEnvFolder}/variables.json`),
    ) as Record<string, string>;
    const expectedSetup: Record<string, string> = {
      HOME: process.env.HOME ?? homedir(),
      USER: process.env.USER ?? "",
      TMPDIR: process.env.TMPDIR ?? "/tmp",
      LANG: process.env.LANG ?? "en_US.UTF-8",
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      HUTCH_HOME: resolve(home),
      HUTCH_NO_UPDATE_CHECK: "1",
      ...(process.platform === "darwin" && { ELECTROBUN_DEVELOPER_ID: "-" }),
    };
    yield* expectThat(
      `setup: Hutch gets only the allowlisted environment (${Object.keys(setupActual).length} vars)`,
      Bun.deepEquals(setupActual, expectedSetup),
      { actual: setupActual, expected: expectedSetup },
    );

    // Check a REAL offline Hutch build with project bunfig.toml preload + .env/.env.local + poisoned caller env.
    const { bundle } = yield* build(envProject, envApp, "dev", cache);
    const preloadRan = yield* fs.exists(preloadMarker);
    const [bundlePath] = yield* Effect.promise(() =>
      Array.fromAsync(
        new Bun.Glob("**/Resources/app/bun/*.js").scan({ cwd: bundle, absolute: true }),
      ),
    );
    const bundleSource = bundlePath ? yield* fs.readFileString(bundlePath) : "";
    const envMatch = /__HELPER_ENV_START__([A-Za-z0-9+/=]+)__HELPER_ENV_END__/.exec(bundleSource);
    const helperEnv = envMatch
      ? (JSON.parse(Buffer.from(envMatch[1]!, "base64").toString("utf8")) as Record<string, string>)
      : undefined;
    const allowedHelperKeys = new Set([
      "HOME",
      "USER",
      "TMPDIR",
      "LANG",
      "PATH",
      "HUTCH_HOME",
      "HUTCH_NO_UPDATE_CHECK",
      "DASH_RELEASE_OFFLINE",
      "ELECTROBUN_DEVELOPER_ID",
      "HUTCH_ACTIVE_CHANNEL",
      "HUTCH_LAUNCHER_PATH",
      "HUTCH_LAUNCHER_VERSION",
      "HUTCH_LAUNCHER_STORAGE_SCHEMA",
      "HUTCH_ELECTROBUN_BUILD_LOCK",
      "ELECTROBUN_BUILD_ENV",
      "ELECTROBUN_OS",
      "ELECTROBUN_ARCH",
      "ELECTROBUN_HOST_ARCH",
    ]);
    const unexpectedKeys = helperEnv
      ? Object.keys(helperEnv).filter((key) => !allowedHelperKeys.has(key))
      : ["<missing helper env>"];
    const startupFilesPreserved =
      (yield* fs.exists(`${envProject}/bunfig.toml`)) && (yield* fs.exists(`${envProject}/.env`));
    yield* expectThat(
      "offline build: Hutch and its Bun helper get only the allowlisted env, use a private per-build HUTCH_HOME, and ignore project preload/.env",
      !preloadRan &&
        helperEnv !== undefined &&
        unexpectedKeys.length === 0 &&
        helperEnv.HUTCH_HOME !== "/wrong" &&
        helperEnv.HUTCH_HOME !== resolve(home) &&
        helperEnv.DASH_RELEASE_OFFLINE === "1" &&
        helperEnv.HUTCH_NO_UPDATE_CHECK === "1" &&
        startupFilesPreserved,
      { preloadRan, unexpectedKeys, helperEnv, bundlePath, startupFilesPreserved },
    );
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        for (const [key, value] of previousEnv) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }),
    ),
  );

  const probeApp: DesktopApp = {
    kind: "game",
    name: "check-quits",
    identifier: "dev.takten.check.quits",
    version: "0.0.1",
    entry: `${import.meta.dir}/quitsApp.ts`,
  };
  const archive = `${cache}/archives/${recorded.core.url.split("/").at(-1)}`;
  const bytes = yield* fs.readFile(archive);
  bytes[1000]! ^= 1;
  yield* fs.writeFile(archive, bytes);
  const { message } = yield* Effect.flip(build(`${cache}/dev`, probeApp, "dev", cache));
  yield* expectThat(
    "an archive with one changed bit stops the build and names the file and both digests",
    message.includes(archive) &&
      message.includes(recorded.core.sha256) &&
      (message.match(/[0-9a-f]{64}/g) ?? []).length === 2,
    message,
  );

  yield* fs.remove(archive);
  const missing = yield* Effect.flip(build(`${cache}/dev`, probeApp, "dev", cache));
  yield* expectThat(
    "a missing archive stops the build, is named and is not downloaded",
    missing._tag === "NoArchiveError" && missing.file === archive && !(yield* fs.exists(archive)),
    missing,
  );

  yield* expectThat(
    "~/.hutch and the shell profiles are as they were",
    Bun.deepEquals(before, yield* personalFiles),
  );

  const bundled = `${home}/${installed(recorded).bun}/${installed(recorded).bunFile}`;
  const ours = yield* testTools(process.execPath, `${cache}/junit-ours.xml`);
  const theirs = yield* testTools(bundled, `${cache}/junit-theirs.xml`);
  const evaluation = evaluateToolRuns(ours, theirs);
  yield* expectThat(
    `tools tests: Bun ${Bun.version} ${ours.pass}/${ours.total} pass (exit ${ours.exitCode}); Bun ${VERSIONS.bun} ${theirs.pass}/${theirs.total} pass (exit ${theirs.exitCode})${evaluation.problems.length > 0 ? ` — ${evaluation.problems.join("; ")}` : ""}`,
    evaluation.ok,
    evaluation,
  );
});

if (import.meta.main) check.pipe(Effect.scoped, Effect.provide(services), BunRuntime.runMain);
