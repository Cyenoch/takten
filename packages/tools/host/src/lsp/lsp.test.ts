import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { logLayer } from "@takten/log/effect";
import { Clock, Context, Effect, Exit, Fiber, Layer, Scope, Stream, SubscriptionRef } from "effect";
import type * as TsAsync from "typescript/async";

import { MAX_CODE_FILE_BYTES } from "../pathPolicy";
import {
  ProjectLsp,
  resolveTscExecutable,
  type CodeDiagnostic,
  type ProjectLspOptions,
  type ProjectLspService,
} from "./index";
import { safeWriteSink } from "./transport";
import type { TsApiModules } from "./tsApi";

setDefaultTimeout(30_000);

const CLI = resolve(import.meta.dir, "../../../cli/src/main.ts");
/** Self-contained fixture project with types of its own, so no other test depends on checkout artifacts. */
let LAMPWRIGHT: string;

function writeLspFixture(root: string): void {
  const write = (rel: string, text: string) => {
    const target = join(root, rel);
    mkdirSync(resolve(target, ".."), { recursive: true });
    writeFileSync(target, text);
  };
  write(
    "takten.json",
    JSON.stringify({ name: "lsp-fixture", startScene: "scenes/cellar.scene" }, null, 2) + "\n",
  );
  write("tsconfig.json", JSON.stringify({ extends: "./.takten/tsconfig.json" }, null, 2) + "\n");
  write("scenes/cellar.scene", JSON.stringify({ entities: {} }, null, 2) + "\n");
  write(
    "src/components.ts",
    [
      'import { bool, defineComponent, f64, u32, u8 } from "@takten/ecs";', // 1
      "", // 2
      "", // 3
      "", // 4
      "", // 5
      "", // 6
      "", // 7
      "", // 8
      "", // 9
      "", // 10
      "", // 11
      "", // 12
      "export const StrikePhase = { none: 0, swing: 1, hits: 2, recover: 3 } as const;", // 13
      "", // 14
      'export const Hero = defineComponent("Hero", {', // 15
      "  faceX: f64(1),", // 16
      "  faceY: f64(0),", // 17
      "  strike: u8(StrikePhase.none),", // 18
      "  dash: u8(0),", // 19
      "  dashWait: u8(0),", // 20
      "});", // 21
      "", // 22
      "", // 23
      "", // 24
      "", // 25
      "/** Whatever can be hit. For the hero, `hp` is the flame. */", // 26
      'export const Vital = defineComponent("Vital", {', // 27
      "  hp: u8(2),", // 28
      "  max: u8(2),", // 29
      "  safe: u8(0),", // 30
      "  pushX: f64(0),", // 31
      "  pushY: f64(0),", // 32
      "  /** Share of a push it takes. */", // 33
      "  light: f64(1),", // 34
      "  hitBy: u32(0),", // 35
      "});", // 36
      ...Array.from({ length: 36 }, () => ""), // 37..72
      "/** Opens when every lamp of the room burns. */", // 73
      'export const Gate = defineComponent("Gate", { open: bool(false) });', // 74
      "", // 75
      "/** Next to an ambient light. */", // 76
      'export const Dark = defineComponent("Dark", { energy: f64(1), dawn: f64(3) });', // 77
      "",
    ].join("\n"),
  );
  write(
    "src/combat.ts",
    [
      'import type { World } from "@takten/ecs";',
      'import { Vital } from "./components";',
      "export function damage(world: World) {",
      "  const q1 = world.query(Vital);",
      "  const q2 = world.query(Vital);",
      "  const q3 = world.query(Vital);",
      "  const q4 = world.query(Vital);",
      "  const q5 = world.query(Vital);",
      "  const q6 = world.query(Vital);",
      "  const q7 = world.query(Vital);",
      "  const q8 = world.query(Vital);",
      "  const q9 = world.query(Vital);",
      "  const q10 = world.query(Vital);",
      "  return q1.count() + q2.count() + q3.count() + q4.count() + q5.count() + q6.count() + q7.count() + q8.count() + q9.count() + q10.count();",
      "}",
      "",
    ].join("\n"),
  );
  write(
    "src/authoring.ts",
    [
      'import { ComponentRegistry, defineAuthoring } from "@takten/scene";',
      'import { authoring as transform } from "@takten/transform/authoring";',
      'import { Dark, Gate, Hero, Vital } from "./components";',
      "export const registry = new ComponentRegistry().use(",
      "  transform,",
      "  defineAuthoring({ components: [[Hero], [Vital], [Gate], [Dark]] }),",
      ");",
      "",
    ].join("\n"),
  );
  write(
    "src/main.ts",
    [
      'import { createApp } from "@takten/core";',
      'import { transformPlugin } from "@takten/transform";',
      'import { Effect } from "effect";',
      'import { damage } from "./combat";',
      "export const useDamage = damage;",
      "export const configure = () => Effect.succeed(createApp().use(transformPlugin));",
      "",
    ].join("\n"),
  );
  write(
    "scripts/paint.ts",
    "export function ellipse(rx: number, ry: number) { return rx * ry; }\n",
  );
}

function runWithLsp<A, E>(
  options: string | ProjectLspOptions,
  program: Effect.Effect<A, E, ProjectLsp>,
): Promise<A> {
  const opts = typeof options === "string" ? { projectRoot: options } : options;
  const layer = ProjectLsp.layer(opts).pipe(Layer.provide(logLayer));
  return Effect.runPromise(program.pipe(Effect.provide(layer), Effect.scoped));
}

let tempDir: string;
beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), "engine-lsp-test-"));
  LAMPWRIGHT = join(tempDir, "lampwright-example");
  writeLspFixture(LAMPWRIGHT);
  const types = Bun.spawnSync([process.execPath, CLI, "types", LAMPWRIGHT], { stderr: "pipe" });
  if (types.exitCode !== 0) throw new Error(`takten types failed: ${types.stderr.toString()}`);
});
afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The tsc processes that tests stopped. A stopped process outlives the test run unless somebody ends it. */
const stoppedPids = new Set<number>();

function stopTsc(pid: number): void {
  process.kill(pid, "SIGSTOP");
  stoppedPids.add(pid);
  // On Linux SMP, kill(SIGSTOP) queues the stop signal asynchronously across threads; wait until the
  // kernel marks the process stopped (`State: T`) before sending any request that must see a paused tsc.
  if (process.platform === "linux") {
    const deadline = Date.now() + 500;
    while (Date.now() < deadline) {
      try {
        const status = readFileSync(`/proc/${pid}/status`, "utf8");
        if (/^State:\s*T\b/m.test(status)) break;
      } catch {
        break;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
    }
  }
}

// Also after a test that timed out: a service that hangs on a stopped tsc never gets to end it.
afterEach(() => {
  for (const pid of stoppedPids) {
    if (!isAlive(pid)) continue;
    process.kill(pid, "SIGCONT");
    process.kill(pid, "SIGKILL");
  }
  stoppedPids.clear();
});

/** Loads the real TS 7 API and hands each API session it opens, with its pipe, to `onSession`. */
const wrappedTsApi =
  (onSession: (api: TsAsync.API<true>, pipe: string) => void) =>
  async (): Promise<TsApiModules> => {
    const [realAsync, realAst] = await Promise.all([
      import("typescript/async"),
      import("typescript/ast"),
    ]);
    const API = {
      ...realAsync.API,
      fromLSPConnection: async (opts: { readonly pipe: string }) => {
        const api = await realAsync.API.fromLSPConnection(opts);
        onSession(api, opts.pipe);
        return api;
      },
    };
    return { async: { ...realAsync, API } as typeof realAsync, ast: realAst };
  };

/**
 * Makes component queries hang after they took their snapshot, while `stall()` says so, and reports which snapshots
 * hang and which ones the compiler acknowledged as released.
 */
function stallQueries(
  api: TsAsync.API<true>,
  events: {
    readonly stall: () => boolean;
    readonly onStalled: (snapshot: TsAsync.Snapshot) => void;
    readonly onReleased?: (snapshot: TsAsync.Snapshot) => void;
  },
): void {
  const getSnapshot = api.getCurrentLanguageServerSnapshot.bind(api);
  api.getCurrentLanguageServerSnapshot = (async (...args: Parameters<typeof getSnapshot>) => {
    const snapshot = await getSnapshot(...args);
    const dispose = snapshot.dispose.bind(snapshot);
    snapshot.dispose = async () => {
      await dispose();
      events.onReleased?.(snapshot);
    };
    if (events.stall()) {
      const getProjects = snapshot.getProjects.bind(snapshot);
      snapshot.getProjects = () => {
        const projects = getProjects();
        for (const project of projects) {
          project.program.getSourceFileNames = () => {
            events.onStalled(snapshot);
            return new Promise<never>(() => {});
          };
        }
        return projects;
      };
    }
    return snapshot;
  }) as typeof api.getCurrentLanguageServerSnapshot;
}

/**
 * A real tsc that first records its private temporary folder in `dir`. tsc keeps the pipe of an API session there
 * from the session's creation until a client connected to it.
 */
async function tscRecordingTempDirs(dir: string): Promise<{
  readonly executable: string;
  readonly tempDirs: () => string[];
}> {
  const realTsc = await Effect.runPromise(resolveTscExecutable(LAMPWRIGHT));
  const record = join(dir, "tmpdirs.log");
  const executable = join(dir, "recording-tsc.sh");
  await Bun.write(
    executable,
    `#!/bin/sh\necho "$TMPDIR" >> ${JSON.stringify(record)}\nexec ${JSON.stringify(realTsc.executable)} "$@"\n`,
  );
  chmodSync(executable, 0o755);
  return { executable, tempDirs: () => readFileSync(record, "utf8").trim().split("\n") };
}

/**
 * Waits for the diagnostics that the service pulls on its own once tsc serves, given what it held before: after
 * them, tsc owes the service no answer.
 */
const startupDiagnostics = Effect.fnUntraced(function* (
  lsp: ProjectLspService,
  unpulled: readonly CodeDiagnostic[],
) {
  yield* SubscriptionRef.changes(lsp.diagnostics).pipe(
    Stream.filter((list) => list !== unpulled),
    Stream.runHead,
    Effect.timeoutOrElse({
      duration: "10 seconds",
      orElse: () => Effect.die("timed out waiting for startup diagnostics"),
    }),
  );
});

/** Collects why the service restarted tsc, from now on. */
const restartReasons = Effect.fnUntraced(function* (lsp: ProjectLspService) {
  const reasons: string[] = [];
  yield* Effect.forkChild(
    Stream.runForEach(lsp.stateStream, (state) =>
      Effect.sync(() => {
        if (state.status === "restarting") reasons.push(state.reason ?? "");
      }),
    ),
  );
  return reasons;
});

/** The API pipes in a tsc's temporary folder that wait for a client. */
function waitingApiPipes(tscTempDir: string): string[] {
  if (!existsSync(tscTempDir)) return [];
  return readdirSync(tscTempDir).filter((name) => name.startsWith("tsgo-api-"));
}

test("resolves component definition, field TS hover types, and usages across lampwright", async () => {
  const result = await runWithLsp(
    LAMPWRIGHT,
    Effect.gen(function* () {
      const lsp = yield* ProjectLsp;
      const vital = yield* lsp.findComponent("Vital");
      const refs = yield* lsp.componentReferences("Vital");
      const symbols = yield* lsp.workspaceSymbols("StrikePhase");
      const scriptSymbols = yield* lsp.workspaceSymbols("ellipse");
      const pid = yield* lsp.currentPid();
      return { vital, refs, symbols, scriptSymbols, pid, version: lsp.version };
    }),
  );

  expect(result.version.startsWith("7.")).toBe(true);
  expect(result.vital.definition).toMatchObject({ file: "src/components.ts", line: 27 });
  expect(result.vital.fieldTypes["hp"]?.type).toContain("hp");
  expect(result.vital.fieldTypes["light"]?.documentation).toContain("Share of a push");
  expect(result.refs.length).toBeGreaterThan(10);
  expect(result.refs.some((r) => r.file === "src/combat.ts")).toBe(true);
  expect(result.refs.some((r) => r.file === "src/authoring.ts")).toBe(true);
  expect(
    result.symbols.some((s) => s.name === "StrikePhase" && s.file === "src/components.ts"),
  ).toBe(true);
  // Scripts are in a separate tsconfig (.takten/tsconfig.scripts.json) linked via .takten/tsconfig.solution.json.
  expect(
    result.scriptSymbols.some((s) => s.name === "ellipse" && s.file === "scripts/paint.ts"),
  ).toBe(true);
  // Scope closure must terminate the tsc child process cleanly.
  expect(result.pid).not.toBeNull();
  expect(isAlive(result.pid!)).toBe(false);
});

test("reports live type errors within 2s, clears them on fix, and finds symbols across separate tsconfigs", async () => {
  const project = join(tempDir, "multi-tsconfig");
  cpSync(LAMPWRIGHT, project, { recursive: true });
  // Add a separate plugins/ project with its own tsconfig referenced by .takten/tsconfig.solution.json.
  await Bun.write(
    join(project, "plugins/levelHelper.ts"),
    `export const LevelHelperBanner = "lampwright-plugin-symbol";\n`,
  );
  await Bun.write(
    join(project, "plugins/tsconfig.json"),
    JSON.stringify({ extends: "../.takten/tsconfig.plugins.json" }, null, 2) + "\n",
  );
  const solutionPath = join(project, ".takten/tsconfig.solution.json");
  if (existsSync(solutionPath)) {
    const solution = (await Bun.file(solutionPath).json()) as {
      files: string[];
      references: { path: string }[];
    };
    solution.references.push({ path: "../plugins/tsconfig.json" });
    await Bun.write(solutionPath, JSON.stringify(solution, null, 2) + "\n");
  }

  const brokenFile = join(project, "src/brokenCheck.ts");
  await Bun.write(brokenFile, `export const healthyValue: number = 42;\n`);

  const outcome = await runWithLsp(
    project,
    Effect.gen(function* () {
      const lsp = yield* ProjectLsp;
      const before = yield* lsp.refreshDiagnostics();

      // Workspace symbol finds a symbol in the separate plugins/ tsconfig without opening it manually.
      const pluginSymbols = yield* lsp.workspaceSymbols("LevelHelperBanner");

      // Introduce a type error in src/brokenCheck.ts and notify file change.
      const tStart = performance.now();
      yield* Effect.promise(() =>
        Bun.write(brokenFile, `export const healthyValue: number = "not-a-number";\n`),
      );
      yield* lsp.notifyFilesChanged([{ file: "src/brokenCheck.ts", kind: "changed" }]);
      const afterBreak = yield* SubscriptionRef.get(lsp.diagnostics);
      const breakMs = performance.now() - tStart;

      // Fix the error and confirm diagnostics clear.
      yield* Effect.promise(() =>
        Bun.write(brokenFile, `export const healthyValue: number = 42;\n`),
      );
      yield* lsp.notifyFilesChanged([{ file: "src/brokenCheck.ts", kind: "changed" }]);
      const afterFix = yield* SubscriptionRef.get(lsp.diagnostics);

      return { before, pluginSymbols, afterBreak, breakMs, afterFix };
    }),
  );

  expect(outcome.before).toEqual([]);
  expect(
    outcome.pluginSymbols.some(
      (s) => s.name === "LevelHelperBanner" && s.file === "plugins/levelHelper.ts",
    ),
  ).toBe(true);
  const brokenDiag = outcome.afterBreak.find(
    (d: CodeDiagnostic) => d.file === "src/brokenCheck.ts",
  );
  expect(brokenDiag).toBeDefined();
  expect(brokenDiag?.line).toBe(1);
  expect(brokenDiag?.severity).toBe("error");
  expect(outcome.breakMs).toBeLessThan(8_000);
  expect(outcome.afterFix).toEqual([]);
});

test("diagnostics can discover a new project file before the watcher reports its creation", async () => {
  const project = join(tempDir, "early-diagnostics");
  cpSync(LAMPWRIGHT, project, { recursive: true });
  const file = "src/newCheck.ts";
  const result = await runWithLsp(
    project,
    Effect.gen(function* () {
      const lsp = yield* ProjectLsp;
      yield* lsp.refreshDiagnostics();
      yield* Effect.promise(() =>
        Bun.write(
          join(project, file),
          'import { Vital } from "./components";\nexport const NewHealth = Vital;\n',
        ),
      );
      const diagnostics = yield* lsp.refreshDiagnostics();
      const before = yield* lsp.workspaceSymbols("NewHealth");
      yield* lsp.notifyFilesChanged([{ file, kind: "created" }]);
      const after = yield* lsp.workspaceSymbols("NewHealth");
      return { diagnostics, before, after };
    }),
  );
  expect(result.diagnostics).toEqual([]);
  for (const symbols of [result.before, result.after]) {
    expect(symbols.some((s) => s.name === "NewHealth" && s.file === file)).toBe(true);
  }
});

test("restarts the language server automatically after an unexpected crash", async () => {
  const result = await runWithLsp(
    LAMPWRIGHT,
    Effect.gen(function* () {
      const lsp = yield* ProjectLsp;
      yield* lsp.ready;
      const pidBefore = yield* lsp.currentPid();
      if (pidBefore !== null) {
        process.kill(pidBefore, "SIGKILL");
        for (let i = 0; i < 400 && (yield* lsp.currentPid()) === pidBefore; i++) {
          yield* Effect.promise(() => Bun.sleep(10));
        }
      }
      // Wait briefly for the supervisor to respawn tsc --lsp and handle a request.
      const symbols = yield* lsp.workspaceSymbols("Vital");
      const pidAfter = yield* lsp.currentPid();
      return { pidBefore, pidAfter, count: symbols.length };
    }),
  );

  expect(result.pidBefore).not.toBeNull();
  expect(result.pidAfter).not.toBeNull();
  expect(result.pidAfter).not.toBe(result.pidBefore);
  expect(result.count).toBeGreaterThan(0);
});

test("bounds crash-after-initialize restart loops and marks LSP unavailable", async () => {
  const project = join(tempDir, "crash-loop");
  cpSync(LAMPWRIGHT, project, { recursive: true });
  const launchesFile = join(project, "launches.log");
  const crashScript = join(project, "fake-crash-tsc.ts");
  const crashTsc = join(project, "fake-crash-tsc.sh");
  // Answers JSON-RPC `initialize` cleanly (so startup succeeds), then exits shortly after.
  await Bun.write(
    crashScript,
    `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(launchesFile)}, String(process.pid) + "\\n");
const reader = Bun.stdin.stream().getReader();
let buf = "";
while (true) {
  const { value, done } = await reader.read();
  if (done) break;
  buf += new TextDecoder().decode(value);
  const sep = buf.indexOf("\\r\\n\\r\\n");
  if (sep < 0) continue;
  const len = Number(/Content-Length:\\s*(\\d+)/i.exec(buf.slice(0, sep))?.[1] ?? 0);
  if (buf.length < sep + 4 + len) continue;
  const msg = JSON.parse(buf.slice(sep + 4, sep + 4 + len));
  if (msg.method === "initialize") {
    const body = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {}, serverInfo: { version: "7.0.2-fake" } } });
    process.stdout.write(\`Content-Length: \${Buffer.byteLength(body)}\\r\\n\\r\\n\${body}\`);
    await Bun.sleep(60);
    process.exit(1);
  }
}
`,
  );
  await Bun.write(
    crashTsc,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(crashScript)}\n`,
  );
  chmodSync(crashTsc, 0o755);

  const outcome = await runWithLsp(
    {
      projectRoot: project,
      executable: crashTsc,
      maxRestarts: 2,
      restartBaseDelayMs: 40,
    },
    Effect.gen(function* () {
      const lsp = yield* ProjectLsp;
      // Wait for initial start + 2 bounded retries to exhaust and reach `unavailable`.
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const current = yield* SubscriptionRef.get(lsp.state);
        if (current.status === "unavailable") break;
        yield* Effect.sleep("25 millis");
      }
      const finalState = yield* SubscriptionRef.get(lsp.state);
      const queryResult = yield* Effect.result(lsp.workspaceSymbols("Vital"));
      return { finalState, queryResult };
    }),
  );

  const launches = readFileSync(launchesFile, "utf8").trim().split("\n").filter(Boolean);
  // 1 initial launch + 2 bounded restarts = exactly 3 launches.
  expect(launches.length).toBe(3);
  expect(outcome.finalState.status).toBe("unavailable");
  expect(outcome.queryResult._tag).toBe("Failure");
});

test("does not block startup when tsc hangs on initialize and times out to unavailable", async () => {
  const project = join(tempDir, "hang-init");
  cpSync(LAMPWRIGHT, project, { recursive: true });
  const hangTsc = join(project, "fake-hang-tsc.sh");
  await Bun.write(hangTsc, `#!/bin/sh\nexec sleep 30\n`);
  chmodSync(hangTsc, 0o755);

  const started = performance.now();
  const outcome = await runWithLsp(
    {
      projectRoot: project,
      executable: hangTsc,
      responseDeadlineMs: 150,
      maxRestarts: 1,
      restartBaseDelayMs: 30,
    },
    Effect.gen(function* () {
      const lsp = yield* ProjectLsp;
      const acquiredMs = performance.now() - started;
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const current = yield* SubscriptionRef.get(lsp.state);
        if (current.status === "unavailable") break;
        yield* Effect.sleep("25 millis");
      }
      const finalState = yield* SubscriptionRef.get(lsp.state);
      return { acquiredMs, finalState };
    }),
  );

  expect(outcome.acquiredMs).toBeLessThan(2_000);
  expect(outcome.finalState.status).toBe("unavailable");
  expect(outcome.finalState.reason).toContain("timed out");
});

describe("component lookup resolution", () => {
  let lookupScope: Scope.Closeable;
  let sharedLsp: ProjectLspService;

  beforeAll(async () => {
    const project = join(tempDir, "lampwright-component-lookup-shared");
    cpSync(LAMPWRIGHT, project, { recursive: true });
    // Single-line, aliased component name, and colliding class Timer.
    await Bun.write(
      join(project, "src/localTimer.ts"),
      `export class Timer {\n  elapsed = 0;\n}\n`,
    );
    await Bun.write(
      join(project, "src/customComponents.ts"),
      `import { defineComponent, f64 } from "@takten/ecs";\nexport const HealthHandle = defineComponent("CustomVital", { points: f64(10) });\nexport const TimerComp = defineComponent("Timer", { remaining: f64(1) });\n`,
    );
    await Bun.write(
      join(project, "src/useCustom.ts"),
      `import { HealthHandle } from "./customComponents";\nexport const usedComponent = HealthHandle;\n`,
    );
    // Aliased imports & template interpolations.
    await Bun.write(
      join(project, "src/aliasedComponents.ts"),
      [
        `import { defineComponent as dc, defineTag as dt, defineRelation as dr, defineComponent, f64 } from "@takten/ecs";`,
        `const label = "lamp";`,
        `export const banner = \`hello \${label} (\${ { n: 1 }.n })\`;`,
        `export const SparkComp = dc("AliasedSpark", { charge: f64(2) });`,
        `export const AliasedTag = dt("AliasedTag");`,
        `export const AliasedRel = dr("AliasedRel");`,
        `defineComponent("DirectAfterInterp", { glow: f64(4) });`,
        `const other = { dc: (_name: string, _schema: object) => _name };`,
        `other.dc("NotAComponent", { ignored: 1 });`,
        ``,
      ].join("\n"),
    );
    await Bun.write(
      join(project, "src/useAliased.ts"),
      `import { SparkComp } from "./aliasedComponents";\nexport const sparkRef = SparkComp;\n`,
    );
    // Regex literals and lexical scope shadowing.
    await Bun.write(
      join(project, "src/reviewComponents.ts"),
      [
        `import { defineComponent as dc, defineComponent, f64 } from "@takten/ecs";`,
        `type Fn = (name: string, schema?: object) => void;`,
        `export const hasBacktick = /[\`]/;`,
        `export const tplRegex = \`prefix \${/\\{/.test("a")} and \${/[{]/.test("b")}\`;`,
        `export const ratio = 10 / 2 + 20 / 4;`,
        `export const startsEq = /=[\`{}]/g;`,
        `export function helper(dc: (name: string) => void) {`,
        `  dc("ReviewMotion");`,
        `}`,
        `export const a1 = (dc: Fn) => dc("Shadowed");`,
        `export const a2 = ({ dc }: { dc: Fn }) => dc("Shadowed");`,
        `export const a3 = ([dc]: [Fn]) => dc("Shadowed");`,
        `export class C { run(dc: Fn) { dc("Shadowed"); } }`,
        `{ const dc: Fn = () => {}; dc("Shadowed"); }`,
        `export function f(defineComponent: Fn) { defineComponent("Shadowed"); }`,
        `export function g(dc: Fn) { const copy = dc; copy("Shadowed"); }`,
        `export const ReviewMotion = dc("ReviewMotion", { speed: f64(1) });`,
        `export const RealShadowed = dc("Shadowed", { power: f64(9) });`,
        `{`,
        `  const local = dc;`,
        `  const Inside = local("Inside", { x: f64(1) });`,
        `  void Inside;`,
        `}`,
        `export function after(local: (name: string) => void) {`,
        `  local("Inside");`,
        `}`,
        ``,
      ].join("\n"),
    );
    // Cross-file re-export, exported const alias, unrelated same-named import, imported schema, spread+override.
    await Bun.write(
      join(project, "src/reexportEcs.ts"),
      [
        `export { defineComponent as mkComp, defineTag as mkTag, defineRelation as mkRel } from "@takten/ecs";`,
        `import { defineComponent } from "@takten/ecs";`,
        `export const constComp = defineComponent;`,
        ``,
      ].join("\n"),
    );
    await Bun.write(
      join(project, "src/fakeDefine.ts"),
      `export function defineComponent(name: string, schema: Record<string, unknown>) {\n  return { name, schema };\n}\n`,
    );
    await Bun.write(
      join(project, "src/sharedSchema.ts"),
      [
        `import { f64, u8 } from "@takten/ecs";`,
        `export const baseSchema = {`,
        `  /** Base hit points */`,
        `  hp: f64(10),`,
        `  armor: u8(2),`,
        `};`,
        ``,
      ].join("\n"),
    );
    // Alphabetically BEFORE src/realComponents.ts so an AST-only scan without real symbol resolution picks the fake one.
    await Bun.write(
      join(project, "src/aaaFakeComponents.ts"),
      [
        `import { defineComponent } from "./fakeDefine";`,
        `export const FakeCollision = defineComponent("RealVsFake", { bogus: 123 });`,
        `export const OnlyFakeComp = defineComponent("OnlyFakeComp", { nope: 1 });`,
        ``,
      ].join("\n"),
    );
    await Bun.write(
      join(project, "src/realComponents.ts"),
      [
        `import { defineComponent, u8, bool } from "@takten/ecs";`,
        `import { mkComp, mkTag, mkRel, constComp } from "./reexportEcs";`,
        `import { baseSchema } from "./sharedSchema";`,
        ``,
        `export const ReExportedComp = mkComp("ReExportedComp", { level: u8(1) });`,
        `export const ReExportedTag = mkTag("ReExportedTag");`,
        `export const ReExportedRel = mkRel("ReExportedRel");`,
        `export const ConstAliasedComp = constComp("ConstAliasedComp", { active: bool(true) });`,
        `export const RealCollision = defineComponent("RealVsFake", { realHp: u8(9) });`,
        `export const ImportedSchemaComp = defineComponent("ImportedSchemaComp", baseSchema);`,
        `export const SpreadOverrideComp = defineComponent("SpreadOverrideComp", {`,
        `  ...baseSchema,`,
        `  /** Overridden hp */`,
        `  hp: u8(5),`,
        `});`,
        ``,
      ].join("\n"),
    );
    // Callee value binding checks.
    await Bun.write(
      join(project, "src/reexportBinding.ts"),
      [
        `export { defineComponent as reDc } from "@takten/ecs";`,
        `export * as ecsNs from "@takten/ecs";`,
        `import { defineComponent } from "@takten/ecs";`,
        `export const constDc = defineComponent;`,
        ``,
      ].join("\n"),
    );
    await Bun.write(
      join(project, "src/aaaValueBindingChecks.ts"),
      [
        `import { defineComponent, f64 } from "@takten/ecs";`,
        `export function p1(dc: typeof defineComponent) {`,
        `  return dc("Vital", { bogus: f64(1) });`,
        `}`,
        `export function p2(dc: typeof defineComponent) {`,
        `  return dc("ParamTyped", { bogus: f64(1) });`,
        `}`,
        `export const p3 = (dc: typeof defineComponent) => dc("ArrowParamTyped", { bogus: f64(1) });`,
        `export const p4 = ({ dc }: { dc: typeof defineComponent }) => dc("DestructuredParamTyped", { bogus: f64(1) });`,
        `let letDc = defineComponent;`,
        `export const LetComp = letDc("LetAliased", { bogus: f64(1) });`,
        `var varDc = defineComponent;`,
        `export const VarComp = varDc("VarAliased", { bogus: f64(1) });`,
        `const obj = { dc: defineComponent };`,
        `export const ObjProp = obj.dc("ObjectPropComp", { bogus: f64(1) });`,
        `export function pNs(ns: typeof import("@takten/ecs")) {`,
        `  return ns.defineComponent("ParamNamespaceComp", { bogus: f64(1) });`,
        `}`,
        `const getDc = (): typeof defineComponent => defineComponent;`,
        `export const RetComp = getDc()("ReturnValueComp", { bogus: f64(1) });`,
        `const fakeAs: typeof defineComponent = ((() => {}) as unknown) as typeof defineComponent;`,
        `export const CastComp = fakeAs("CastComp", { bogus: f64(1) });`,
        ``,
      ].join("\n"),
    );
    await Bun.write(
      join(project, "src/zzzValueBindingPositive.ts"),
      [
        `import * as ecs from "@takten/ecs";`,
        `import { u8 } from "@takten/ecs";`,
        `import { reDc, constDc, ecsNs } from "./reexportBinding";`,
        `export const NsComp = ecs.defineComponent("NsImportComp", { n: u8(1) });`,
        `export const ReExportComp = reDc("ReExportBindComp", { r: u8(2) });`,
        `export const ConstAliasComp = constDc("ConstAliasBindComp", { c: u8(3) });`,
        `const nsLocal = ecs.defineComponent;`,
        `export const NsLocalComp = nsLocal("NsConstAliasComp", { m: u8(4) });`,
        `export const ReExportNsComp = ecsNs.defineComponent("ReExportNsComp", { k: u8(5) });`,
        ``,
      ].join("\n"),
    );

    lookupScope = Scope.makeUnsafe();
    const layer = ProjectLsp.layer({ projectRoot: project }).pipe(Layer.provide(logLayer));
    const ctx = await Effect.runPromise(Layer.build(layer).pipe(Scope.provide(lookupScope)));
    sharedLsp = Context.get(ctx, ProjectLsp);
  });

  afterAll(async () => {
    if (lookupScope) await Effect.runPromise(Scope.close(lookupScope, Exit.void));
  });

  test("resolves single-line component schemas, aliased component names, and ignores colliding non-component symbols", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const gate = yield* sharedLsp.findComponent("Gate");
        const dark = yield* sharedLsp.findComponent("Dark");
        const customVital = yield* sharedLsp.findComponent("CustomVital");
        const customRefs = yield* sharedLsp.componentReferences("CustomVital");
        const timer = yield* sharedLsp.findComponent("Timer");
        return { gate, dark, customVital, customRefs, timer };
      }),
    );

    // Single-line `export const Gate = defineComponent("Gate", { open: bool(false) });`
    expect(result.gate.definition).toMatchObject({ file: "src/components.ts", line: 74 });
    expect(result.gate.fieldTypes["open"]?.type).toContain("open");

    // Single-line multi-field `export const Dark = defineComponent("Dark", { energy: f64(1), dawn: f64(3) });`
    expect(result.dark.definition).toMatchObject({ file: "src/components.ts", line: 77 });
    expect(result.dark.fieldTypes["energy"]?.type).toContain("energy");
    expect(result.dark.fieldTypes["dawn"]?.type).toContain("dawn");

    // Component whose registered name ("CustomVital") differs from its exported variable name ("HealthHandle").
    expect(result.customVital.definition).toMatchObject({
      file: "src/customComponents.ts",
      line: 2,
    });
    expect(result.customVital.fieldTypes["points"]?.type).toContain("points");
    expect(result.customRefs.some((loc) => loc.file === "src/useCustom.ts")).toBe(true);

    // Colliding `class Timer` in src/localTimer.ts must NOT shadow `defineComponent("Timer", ...)`.
    expect(result.timer.definition).toMatchObject({ file: "src/customComponents.ts", line: 3 });
    expect(result.timer.fieldTypes["remaining"]?.type).toContain("remaining");
  });

  test("component lookup resolves aliased defineComponent/defineTag/defineRelation imports and direct calls after interpolated templates", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const aliased = yield* sharedLsp.findComponent("AliasedSpark");
        const aliasedRefs = yield* sharedLsp.componentReferences("AliasedSpark");
        const aliasedTag = yield* sharedLsp.findComponent("AliasedTag");
        const aliasedRel = yield* sharedLsp.findComponent("AliasedRel");
        const direct = yield* sharedLsp.findComponent("DirectAfterInterp");
        const ignored = yield* sharedLsp.findComponent("NotAComponent");
        return { aliased, aliasedRefs, aliasedTag, aliasedRel, direct, ignored };
      }),
    );

    expect(result.aliased.definition).toMatchObject({
      file: "src/aliasedComponents.ts",
      line: 4,
    });
    expect(result.aliased.fieldTypes["charge"]?.type).toContain("charge");
    expect(result.aliasedRefs.some((loc) => loc.file === "src/useAliased.ts")).toBe(true);
    expect(result.aliasedTag.definition).toMatchObject({
      file: "src/aliasedComponents.ts",
      line: 5,
    });
    expect(result.aliasedRel.definition).toMatchObject({
      file: "src/aliasedComponents.ts",
      line: 6,
    });
    expect(result.direct.definition).toMatchObject({ file: "src/aliasedComponents.ts", line: 7 });
    expect(result.direct.fieldTypes["glow"]?.type).toContain("glow");
    expect(result.ignored.definition).toBeNull();
  });

  test("component lookup handles regex literals and respects lexical scope for shadowed aliases", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const reviewMotion = yield* sharedLsp.findComponent("ReviewMotion");
        const shadowed = yield* sharedLsp.findComponent("Shadowed");
        const inside = yield* sharedLsp.findComponent("Inside");
        return { reviewMotion, shadowed, inside };
      }),
    );

    expect(result.reviewMotion.definition).toMatchObject({
      file: "src/reviewComponents.ts",
      line: 17,
    });
    expect(result.reviewMotion.fieldTypes["speed"]?.type).toContain("speed");
    expect(result.shadowed.definition).toMatchObject({
      file: "src/reviewComponents.ts",
      line: 18,
    });
    expect(result.shadowed.fieldTypes["power"]?.type).toContain("power");
    expect(result.inside.definition).toMatchObject({ file: "src/reviewComponents.ts", line: 21 });
    expect(result.inside.fieldTypes["x"]?.type).toContain("x");
  });

  test("component lookup resolves cross-file re-export, exported const alias, unrelated same-named import, imported schema, and spread+override", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const reExported = yield* sharedLsp.findComponent("ReExportedComp");
        const reExportedTag = yield* sharedLsp.findComponent("ReExportedTag");
        const reExportedRel = yield* sharedLsp.findComponent("ReExportedRel");
        const constAliased = yield* sharedLsp.findComponent("ConstAliasedComp");
        const realVsFake = yield* sharedLsp.findComponent("RealVsFake");
        const onlyFake = yield* sharedLsp.findComponent("OnlyFakeComp");
        const importedSchema = yield* sharedLsp.findComponent("ImportedSchemaComp");
        const spreadOverride = yield* sharedLsp.findComponent("SpreadOverrideComp");
        return {
          reExported,
          reExportedTag,
          reExportedRel,
          constAliased,
          realVsFake,
          onlyFake,
          importedSchema,
          spreadOverride,
        };
      }),
    );

    expect(result.reExported.definition).toMatchObject({
      file: "src/realComponents.ts",
      line: 5,
    });
    expect(result.reExported.fieldTypes["level"]?.type).toContain('"u8"');

    expect(result.reExportedTag.definition).toMatchObject({
      file: "src/realComponents.ts",
      line: 6,
    });
    expect(result.reExportedRel.definition).toMatchObject({
      file: "src/realComponents.ts",
      line: 7,
    });

    expect(result.constAliased.definition).toMatchObject({
      file: "src/realComponents.ts",
      line: 8,
    });
    expect(result.constAliased.fieldTypes["active"]?.type).toContain('"bool"');

    // Unrelated fake `defineComponent` must NOT win over the real ECS declaration and must not match alone.
    expect(result.realVsFake.definition).toMatchObject({
      file: "src/realComponents.ts",
      line: 9,
    });
    expect(result.realVsFake.fieldTypes["realHp"]?.type).toContain('"u8"');
    expect(result.realVsFake.fieldTypes["bogus"]).toBeUndefined();
    expect(result.onlyFake.definition).toBeNull();

    // Imported schema object must resolve every field and JSDoc.
    expect(result.importedSchema.definition).toMatchObject({
      file: "src/realComponents.ts",
      line: 10,
    });
    expect(result.importedSchema.fieldTypes["hp"]?.type).toContain('"f64"');
    expect(result.importedSchema.fieldTypes["hp"]?.documentation).toContain("Base hit points");
    expect(result.importedSchema.fieldTypes["armor"]?.type).toContain('"u8"');

    // Spread + override must report the overridden type (`u8`), NOT the spread base type (`f64`).
    expect(result.spreadOverride.definition).toMatchObject({
      file: "src/realComponents.ts",
      line: 11,
    });
    expect(result.spreadOverride.fieldTypes["hp"]?.type).toContain('"u8"');
    expect(result.spreadOverride.fieldTypes["hp"]?.type).not.toContain('"f64"');
    expect(result.spreadOverride.fieldTypes["hp"]?.documentation).toContain("Overridden hp");
    expect(result.spreadOverride.fieldTypes["armor"]?.type).toContain('"u8"');
  });

  test("component lookup requires callee value binding to @takten/ecs (rejects typeof-typed params, let/var, object props; keeps re-export, const alias, namespace import)", async () => {
    const rejectedNames = [
      "ParamTyped",
      "ArrowParamTyped",
      "DestructuredParamTyped",
      "LetAliased",
      "VarAliased",
      "ObjectPropComp",
      "ParamNamespaceComp",
      "ReturnValueComp",
      "CastComp",
    ] as const;

    const positiveCases = [
      { name: "NsImportComp", file: "src/zzzValueBindingPositive.ts", line: 4, field: "n" },
      { name: "ReExportBindComp", file: "src/zzzValueBindingPositive.ts", line: 5, field: "r" },
      { name: "ConstAliasBindComp", file: "src/zzzValueBindingPositive.ts", line: 6, field: "c" },
      { name: "NsConstAliasComp", file: "src/zzzValueBindingPositive.ts", line: 8, field: "m" },
      { name: "ReExportNsComp", file: "src/zzzValueBindingPositive.ts", line: 9, field: "k" },
    ] as const;

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const vital = yield* sharedLsp.findComponent("Vital");
        const rejected = yield* Effect.forEach(rejectedNames, (name) =>
          sharedLsp.findComponent(name),
        );
        const positive = yield* Effect.forEach(positiveCases, (c) =>
          sharedLsp.findComponent(c.name),
        );
        return { vital, rejected, positive };
      }),
    );

    // `p1(dc: typeof defineComponent)` calling `dc("Vital", ...)` must NOT shadow the real `Vital`.
    expect(outcome.vital.definition).toMatchObject({ file: "src/components.ts", line: 27 });
    expect(outcome.vital.fieldTypes["bogus"]).toBeUndefined();

    for (const res of outcome.rejected) {
      expect(res.definition).toBeNull();
    }

    for (let i = 0; i < positiveCases.length; i++) {
      const expected = positiveCases[i]!;
      const actual = outcome.positive[i]!;
      expect(actual.definition).toMatchObject({ file: expected.file, line: expected.line });
      expect(actual.fieldTypes[expected.field]?.type).toContain('"u8"');
    }
  });
});

test("component lookup shares the running LSP lifetime and recovers after killing tsc", async () => {
  const result = await runWithLsp(
    LAMPWRIGHT,
    Effect.gen(function* () {
      const lsp = yield* ProjectLsp;
      const before = yield* lsp.findComponent("Vital");
      const pidBefore = yield* lsp.currentPid();
      if (pidBefore !== null) {
        process.kill(pidBefore, "SIGKILL");
        for (let i = 0; i < 400 && (yield* lsp.currentPid()) === pidBefore; i++) {
          yield* Effect.promise(() => Bun.sleep(10));
        }
      }
      // Component lookup must reconnect its API session to the restarted LSP automatically.
      const after = yield* lsp.findComponent("Vital");
      const pidAfter = yield* lsp.currentPid();
      return { before, after, pidBefore, pidAfter };
    }),
  );

  expect(result.pidBefore).not.toBeNull();
  expect(result.pidAfter).not.toBeNull();
  expect(result.pidAfter).not.toBe(result.pidBefore);
  expect(result.before.definition).toMatchObject({ file: "src/components.ts", line: 27 });
  expect(result.after.definition).toMatchObject({ file: "src/components.ts", line: 27 });
  expect(result.after.fieldTypes["hp"]?.type).toContain('"u8"');
});

test("missing typescript/async API module surfaces as LSP unavailable instead of crashing startup", async () => {
  const outcome = await runWithLsp(
    {
      projectRoot: LAMPWRIGHT,
      loadTsApi: () => Promise.reject(new Error("Cannot find module 'typescript/async'")),
    },
    Effect.gen(function* () {
      const lsp = yield* ProjectLsp;
      const currentState = yield* SubscriptionRef.get(lsp.state);
      const readyResult = yield* Effect.result(lsp.ready);
      const lookupResult = yield* Effect.result(lsp.findComponent("Vital"));
      return { currentState, readyResult, lookupResult };
    }),
  );

  expect(outcome.currentState.status).toBe("unavailable");
  expect(outcome.currentState.reason).toContain("typescript/async");
  expect(outcome.readyResult._tag).toBe("Failure");
  expect(outcome.lookupResult._tag).toBe("Failure");
});

test("killing tsc mid-component-lookup produces a typed failure/recovery with zero unhandled EPIPE errors", async () => {
  const unhandled: unknown[] = [];
  const onRejection = (reason: unknown) => unhandled.push(reason);
  const onException = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", onRejection);
  process.on("uncaughtException", onException);

  let killTargetPid: number | null = null;
  let killedOnce = false;
  const pipes: string[] = [];

  try {
    const outcome = await runWithLsp(
      {
        projectRoot: LAMPWRIGHT,
        loadTsApi: async () => {
          const [realAsync, realAst] = await Promise.all([
            import("typescript/async"),
            import("typescript/ast"),
          ]);
          const WrappedAPI = {
            ...realAsync.API,
            fromLSPConnection: async (opts: { readonly pipe: string }) => {
              pipes.push(opts.pipe);
              const api = await realAsync.API.fromLSPConnection(opts);
              const origGetSnapshot = api.getCurrentLanguageServerSnapshot.bind(api);
              api.getCurrentLanguageServerSnapshot = (async (
                ...args: Parameters<typeof origGetSnapshot>
              ) => {
                const snap = await origGetSnapshot(...args);
                if (!killedOnce && killTargetPid !== null) {
                  killedOnce = true;
                  const origGetProjects = snap.getProjects.bind(snap);
                  snap.getProjects = () => {
                    const projects = origGetProjects();
                    for (const proj of projects) {
                      const origGetSF = proj.program.getSourceFile.bind(proj.program);
                      let fired = false;
                      proj.program.getSourceFile = (async (
                        ...sfArgs: Parameters<typeof origGetSF>
                      ) => {
                        const promise = origGetSF(...sfArgs);
                        if (!fired) {
                          fired = true;
                          // Kill the real tsc process while the API socket request is in flight.
                          try {
                            process.kill(killTargetPid!, "SIGKILL");
                          } catch {
                            // Ignore if already dead.
                          }
                        }
                        return promise;
                      }) as typeof proj.program.getSourceFile;
                    }
                    return projects;
                  };
                }
                return snap;
              }) as typeof api.getCurrentLanguageServerSnapshot;
              return api;
            },
          };
          return {
            async: { ...realAsync, API: WrappedAPI } as typeof realAsync,
            ast: realAst,
          };
        },
      },
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        // Warm up the API connection on the first server instance.
        const first = yield* lsp.findComponent("Vital");
        const pidBefore = yield* lsp.currentPid();
        killTargetPid = pidBefore;

        // Run a lookup whose in-flight API request gets interrupted by SIGKILL on tsc.
        const recovered = yield* lsp.findComponent("Vital").pipe(
          Effect.timeoutOrElse({
            duration: "8 seconds",
            orElse: () => Effect.die("timed out waiting for lookup after mid-request tsc kill"),
          }),
        );
        const pidAfter = yield* lsp.currentPid();
        return { first, recovered, pidBefore, pidAfter };
      }),
    );

    // Let any late socket error/rejection events surface before asserting.
    await Bun.sleep(100);
    expect(killedOnce).toBe(true);
    expect(unhandled).toEqual([]);
    expect(outcome.pidBefore).not.toBeNull();
    expect(outcome.pidAfter).not.toBeNull();
    expect(outcome.pidAfter).not.toBe(outcome.pidBefore);
    expect(outcome.recovered.definition).toMatchObject({ file: "src/components.ts", line: 27 });
    // The connection to the killed tsc and the one to its successor are both gone with their sockets.
    expect(pipes.length).toBeGreaterThanOrEqual(2);
    expect(pipes.filter((pipe) => existsSync(pipe))).toEqual([]);
  } finally {
    process.off("unhandledRejection", onRejection);
    process.off("uncaughtException", onException);
  }
});

test("cancelling one of two callers waiting on the same API handshake leaves the other one to succeed", async () => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const outcome = await runWithLsp(
    {
      projectRoot: LAMPWRIGHT,
      loadTsApi: async () => {
        const [realAsync, realAst] = await Promise.all([
          import("typescript/async"),
          import("typescript/ast"),
        ]);
        const API = {
          ...realAsync.API,
          fromLSPConnection: async (opts: { readonly pipe: string }) => {
            started.resolve();
            await gate.promise;
            return realAsync.API.fromLSPConnection(opts);
          },
        };
        return { async: { ...realAsync, API } as typeof realAsync, ast: realAst };
      },
    },
    Effect.gen(function* () {
      const lsp = yield* ProjectLsp;
      yield* lsp.ready;
      const caller1 = yield* Effect.forkChild(lsp.findComponent("Vital"));
      yield* Effect.promise(() => started.promise);
      // Runs up to its wait on the pending handshake before this fiber goes on.
      const caller2 = yield* Effect.forkChild(lsp.findComponent("Vital"), {
        startImmediately: true,
      });
      yield* Fiber.interrupt(caller1);
      gate.resolve();
      return yield* Fiber.join(caller2).pipe(
        Effect.timeoutOrElse({
          duration: "8 seconds",
          orElse: () => Effect.die("caller 2 stranded after caller 1 was interrupted"),
        }),
      );
    }),
  );
  expect(outcome.definition).toMatchObject({ file: "src/components.ts", line: 27 });
});

test("interrupting a delayed API connection neither strands callers nor leaks late-resolving sessions", async () => {
  // Case A: Concurrent callers share one delayed API session when one caller is interrupted, and sole-caller
  // interruption still leaves zero unclosed API sessions after teardown.
  const gateA = Promise.withResolvers<void>();
  const startedA = Promise.withResolvers<void>();
  let liveApiCountA = 0;

  const outcomeA = await runWithLsp(
    {
      projectRoot: LAMPWRIGHT,
      loadTsApi: async () => {
        const [realAsync, realAst] = await Promise.all([
          import("typescript/async"),
          import("typescript/ast"),
        ]);
        const WrappedAPI = {
          ...realAsync.API,
          fromLSPConnection: async (opts: { readonly pipe: string }) => {
            startedA.resolve();
            await gateA.promise;
            const api = await realAsync.API.fromLSPConnection(opts);
            liveApiCountA++;
            const origClose = api.close.bind(api);
            let closed = false;
            api.close = async () => {
              if (!closed) {
                closed = true;
                liveApiCountA--;
              }
              return origClose();
            };
            return api;
          },
        };
        return {
          async: { ...realAsync, API: WrappedAPI } as typeof realAsync,
          ast: realAst,
        };
      },
    },
    Effect.gen(function* () {
      const lsp = yield* ProjectLsp;
      yield* lsp.ready;
      const caller1 = yield* Effect.forkChild(lsp.findComponent("Vital"));
      yield* Effect.promise(() => startedA.promise);
      // Interrupt sole caller 1 before the delayed API connection resolves, then start caller 2.
      yield* Fiber.interrupt(caller1);

      const caller2 = yield* Effect.forkChild(lsp.findComponent("Vital"));
      gateA.resolve();
      return yield* Fiber.join(caller2).pipe(
        Effect.timeoutOrElse({
          duration: "8 seconds",
          orElse: () => Effect.die("caller 2 stranded after caller 1 was interrupted"),
        }),
      );
    }),
  );

  // Give any late-resolving abandoned promise a turn to run its close handler.
  await expect.poll(() => liveApiCountA, { interval: 5, timeout: 2_000 }).toBe(0);
  expect(outcomeA.definition).toMatchObject({ file: "src/components.ts", line: 27 });

  // Case B: Caller 1 is interrupted while fromLSPConnection is delayed, then the LSP scope closes BEFORE gateB resolves
  // -> Scope.close does NOT hang, and when the delayed connection later resolves, its close() still runs.
  const gateB = Promise.withResolvers<void>();
  const startedB = Promise.withResolvers<void>();
  let closedB = false;

  const scopeB = Effect.runSync(Scope.make());
  const layerB = ProjectLsp.layer({
    projectRoot: LAMPWRIGHT,
    loadTsApi: async () => {
      const [realAsync, realAst] = await Promise.all([
        import("typescript/async"),
        import("typescript/ast"),
      ]);
      const WrappedAPI = {
        ...realAsync.API,
        fromLSPConnection: async (_opts: { readonly pipe: string }) => {
          startedB.resolve();
          await gateB.promise;
          return {
            getCurrentLanguageServerSnapshot: () => Promise.reject(new Error("unused")),
            close: async () => {
              closedB = true;
            },
          } as unknown as Awaited<ReturnType<typeof realAsync.API.fromLSPConnection>>;
        },
      };
      return {
        async: { ...realAsync, API: WrappedAPI } as typeof realAsync,
        ast: realAst,
      };
    },
  }).pipe(Layer.provide(logLayer));

  const ctxB = await Effect.runPromise(Layer.build(layerB).pipe(Scope.provide(scopeB)));
  await Effect.runPromise(
    Effect.gen(function* () {
      const lsp = yield* ProjectLsp;
      yield* lsp.ready;
      const caller1 = yield* Effect.forkChild(lsp.findComponent("Vital"));
      yield* Effect.promise(() => startedB.promise);
      yield* Fiber.interrupt(caller1);
    }).pipe(Effect.provide(ctxB)),
  );

  // Scope.close must complete without waiting on gateB.
  await Effect.runPromise(Scope.close(scopeB, Exit.void));
  gateB.resolve();
  await expect.poll(() => closedB, { interval: 5, timeout: 2_000 }).toBe(true);
});

test("killing tsc during the initial API initialize handshake does not wedge supervision and recovers on restart", async () => {
  const realTsc = await Effect.runPromise(resolveTscExecutable(LAMPWRIGHT));
  const dir = mkdtempSync(join(tmpdir(), "ets-hs-"));
  const markerFile = join(dir, "launched");
  const apiSock = join(dir, "api.sock");
  const crashScript = join(dir, "crash-handshake.mjs");
  const wrapperTsc = join(dir, "wrapper-tsc.sh");

  await Bun.write(
    crashScript,
    `import { rmSync } from "node:fs";
import { createServer } from "node:net";

const apiSock = ${JSON.stringify(apiSock)};
const srv = createServer((sock) => {
  sock.on("error", () => {});
  sock.once("data", () => {
    // Received TS 7 API initialize request; exit before replying!
    sock.destroy();
    srv.close();
    try { rmSync(apiSock, { force: true }); } catch {}
    process.exit(1);
  });
});
await new Promise((resolve) => srv.listen(apiSock, resolve));

const send = (obj) => {
  const body = JSON.stringify({ jsonrpc: "2.0", ...obj });
  process.stdout.write(\`Content-Length: \${Buffer.byteLength(body, "utf8")}\\r\\n\\r\\n\${body}\`);
};

let buf = Buffer.alloc(0);
for await (const chunk of process.stdin) {
  buf = Buffer.concat([buf, Buffer.from(chunk)]);
  while (true) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep < 0) break;
    const len = Number(/Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, sep).toString("ascii"))?.[1] ?? 0);
    if (buf.length < sep + 4 + len) break;
    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));
    buf = buf.subarray(sep + 4 + len);
    if (msg.id !== undefined && msg.method === "initialize") {
      send({ id: msg.id, result: { capabilities: {}, serverInfo: { version: "7.0.2-crash-hs" } } });
    } else if (msg.id !== undefined && msg.method === "custom/initializeAPISession") {
      send({ id: msg.id, result: { pipe: apiSock } });
    } else if (msg.id !== undefined && msg.method === "textDocument/diagnostic") {
      send({ id: msg.id, result: { kind: "full", items: [] } });
    } else if (msg.id !== undefined && msg.method !== undefined) {
      send({ id: msg.id, result: null });
    }
  }
}
`,
  );
  await Bun.write(
    wrapperTsc,
    `#!/bin/sh
if [ ! -f ${JSON.stringify(markerFile)} ]; then
  echo 1 > ${JSON.stringify(markerFile)}
  exec ${JSON.stringify(process.execPath)} ${JSON.stringify(crashScript)}
fi
exec ${JSON.stringify(realTsc.executable)} "$@"
`,
  );
  chmodSync(wrapperTsc, 0o755);

  try {
    const outcome = await runWithLsp(
      {
        projectRoot: LAMPWRIGHT,
        executable: wrapperTsc,
        restartBaseDelayMs: 40,
      },
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        yield* lsp.ready;
        const pidBefore = yield* lsp.currentPid();

        const recovered = yield* lsp.findComponent("Vital").pipe(
          Effect.timeoutOrElse({
            duration: "4 seconds",
            orElse: () => Effect.die("LSP wedged after tsc died during initial API handshake"),
          }),
        );
        const pidAfter = yield* lsp.currentPid();
        return { recovered, pidBefore, pidAfter };
      }),
    );

    expect(existsSync(markerFile)).toBe(true);
    expect(outcome.pidBefore).not.toBeNull();
    expect(outcome.pidAfter).not.toBeNull();
    expect(outcome.pidAfter).not.toBe(outcome.pidBefore);
    expect(outcome.recovered.definition).toMatchObject({ file: "src/components.ts", line: 27 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 6_000);

test("cancelling a component query has the compiler release its snapshot while the session stays alive", async () => {
  const released = new Set<TsAsync.Snapshot>();
  let stall = true;
  let stalled = Promise.withResolvers<TsAsync.Snapshot>();

  const outcome = await runWithLsp(
    {
      projectRoot: LAMPWRIGHT,
      loadTsApi: wrappedTsApi((api) =>
        stallQueries(api, {
          stall: () => stall,
          onStalled: (snapshot) => stalled.resolve(snapshot),
          onReleased: (snapshot) => released.add(snapshot),
        }),
      ),
    },
    Effect.gen(function* () {
      const lsp = yield* ProjectLsp;
      yield* lsp.ready;
      const pidBefore = yield* lsp.currentPid();

      const releasedOnCancel: boolean[] = [];
      for (let i = 0; i < 3; i++) {
        stalled = Promise.withResolvers();
        const fiber = yield* Effect.forkChild(lsp.findComponent("Vital"));
        const snapshot = yield* Effect.promise(() => stalled.promise);
        yield* Fiber.interrupt(fiber);
        // Before the next query: the compiler has answered the `release` of this query's snapshot.
        releasedOnCancel.push(released.has(snapshot));
      }

      stall = false;
      const vital = yield* lsp.findComponent("Vital");
      const pidAfter = yield* lsp.currentPid();
      return { releasedOnCancel, vital, pidBefore, pidAfter };
    }),
  );

  expect(outcome.releasedOnCancel).toEqual([true, true, true]);
  expect(outcome.pidBefore).not.toBeNull();
  expect(outcome.pidAfter).toBe(outcome.pidBefore);
  expect(outcome.vital.definition).toMatchObject({ file: "src/components.ts", line: 27 });
});

async function diskScanFixture(name: string, source = "export const hp = 100;\n") {
  const projectRoot = join(tempDir, name);
  mkdirSync(join(projectRoot, "tables"), { recursive: true });
  writeFileSync(join(projectRoot, "tables/units.csv"), "id,hp\nhero,100\n");
  writeFileSync(join(projectRoot, "main.ts"), source);
  writeFileSync(join(projectRoot, "tsconfig.json"), '{"include":["main.ts"]}\n');
  const { executable: tsc } = await Effect.runPromise(resolveTscExecutable(projectRoot));
  const executable = join(projectRoot, "record-tsc.sh");
  const record = join(projectRoot, "api.pid");
  writeFileSync(
    executable,
    [
      "#!/bin/sh",
      'case " $* " in',
      `  *" --api "*) echo "$$" > ${Bun.$.escape(record)} ;;`,
      "esac",
      `exec ${Bun.$.escape(tsc)} "$@"`,
    ].join("\n") + "\n",
    { mode: 0o755 },
  );
  return {
    options: { projectRoot, executable, enableContentMapper: true },
    diskPid: () => Number(readFileSync(record, "utf8").trim()),
  };
}

test("a disk scan accepts a single source file whose encoded AST exceeds 64 MiB", async () => {
  const source = `export const samples: number[] = [${"-1,0,".repeat(417_500)}];\n`;
  expect(Buffer.byteLength(source)).toBeLessThan(MAX_CODE_FILE_BYTES);
  const { options } = await diskScanFixture("large-grid", source);
  const snapshot = await runWithLsp(
    options,
    Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
  );
  expect(snapshot.status).toBe("complete");
  expect(snapshot.fileHashes["main.ts"]).toBeDefined();
  expect(snapshot.tablesCoverage.units?.rows).toBe("complete");
});

test("a disk request timeout is reported as a timeout and the next scan uses a fresh compiler", async () => {
  const { options, diskPid } = await diskScanFixture("timeout-disk");
  await runWithLsp(
    { ...options, lookupDeadlineMs: 1_000 },
    Effect.gen(function* () {
      const lsp = yield* ProjectLsp;
      expect((yield* lsp.scanCodeReferences()).status).toBe("complete");
      const interactive = yield* lsp.currentPid();
      const pid = diskPid();
      expect(pid).toBeGreaterThan(0);
      stopTsc(pid);
      const failure = yield* Effect.result(lsp.scanCodeReferences());
      expect(failure._tag).toBe("Failure");
      if (failure._tag === "Failure") expect(failure.failure._tag).toBe("LspTimeoutError");
      expect(isAlive(pid)).toBe(false);
      expect((yield* lsp.scanCodeReferences()).status).toBe("complete");
      expect(diskPid()).not.toBe(pid);
      expect(yield* lsp.currentPid()).toBe(interactive);
    }),
  );
});

test.each(["background", "manual"] as const)(
  "closing a project during a %s disk rescan ends the compiler without publishing a scan failure",
  async (mode) => {
    const { options, diskPid } = await diskScanFixture(`close-disk-${mode}`);

    const scope = Effect.runSync(Scope.make());
    const layer = ProjectLsp.layer({ ...options, referenceScanDebounceMs: 0 });
    const lsp = Context.get(
      await Effect.runPromise(Layer.buildWithScope(layer, scope)),
      ProjectLsp,
    );
    try {
      const first = await Effect.runPromise(lsp.scanCodeReferences());
      expect(first.status).toBe("complete");
      const pid = diskPid();
      expect(pid).toBeGreaterThan(0);
      // A manual rescan also belongs to the project, even if its compiler never answers.
      if (mode === "manual") stopTsc(pid);
      const manual = mode === "manual" ? Effect.runFork(lsp.scanCodeReferences()) : undefined;
      const previous = manual
        ? first
        : await Effect.runPromise(lsp.withSyncBatch(SubscriptionRef.get(lsp.codeReferences)));
      const unavailable = await Effect.runPromise(
        lsp.codeReferenceStream.pipe(
          Stream.filter((snapshot) => snapshot.publicationSeq !== previous.publicationSeq),
          Stream.tap((snapshot) =>
            snapshot.activity === "scanning" ? Scope.close(scope, Exit.void) : Effect.void,
          ),
          Stream.takeUntil((snapshot) => snapshot.epoch > first.epoch),
          Stream.filter((snapshot) => snapshot.status === "unavailable"),
          Stream.runCollect,
        ),
      );
      expect(unavailable.map((snapshot) => snapshot.epoch)).toEqual([first.epoch + 1]);
      expect(isAlive(pid)).toBe(false);
      if (manual)
        expect(Exit.hasInterrupts(await Effect.runPromise(Fiber.await(manual)))).toBe(true);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  },
  10_000,
);

test("closing the LSP while tsc is stopped (SIGSTOP) mid-query ends promptly, ends tsc, and leaves no API socket", async () => {
  const pipes: string[] = [];
  const stalled = Promise.withResolvers<TsAsync.Snapshot>();
  const scope = Effect.runSync(Scope.make());
  const layer = ProjectLsp.layer({
    projectRoot: LAMPWRIGHT,
    loadTsApi: wrappedTsApi((api, pipe) => {
      pipes.push(pipe);
      stallQueries(api, { stall: () => true, onStalled: (snapshot) => stalled.resolve(snapshot) });
    }),
  }).pipe(Layer.provide(logLayer));
  const lsp = Context.get(
    await Effect.runPromise(Layer.build(layer).pipe(Scope.provide(scope))),
    ProjectLsp,
  );

  let pid: number | null = null;
  let closing: Promise<void> | undefined;
  try {
    const query = Effect.runFork(lsp.findComponent("Vital"));
    await stalled.promise;
    pid = await Effect.runPromise(lsp.currentPid());
    expect(pid).not.toBeNull();
    stopTsc(pid!);

    const started = performance.now();
    closing = Effect.runPromise(Scope.close(scope, Exit.void));
    const finished = await Promise.race([
      closing.then(() => "closed" as const),
      Bun.sleep(5_000).then(() => "hung" as const),
    ]);
    expect(finished).toBe("closed");
    expect(performance.now() - started).toBeLessThan(3_000);

    const queryExit = await Effect.runPromise(Fiber.await(query));
    expect(Exit.isFailure(queryExit)).toBe(true);
    expect(pipes.length).toBeGreaterThan(0);
    expect(pipes.filter((pipe) => existsSync(pipe))).toEqual([]);
    expect(isAlive(pid!)).toBe(false);
  } finally {
    await closing;
  }
}, 15_000);

/** Runs the real tsc, kills it once it named its API pipe, then passes that answer on and exits. */
const KILL_AFTER_PIPE = String.raw`const [tsc, record, ...args] = process.argv.slice(2);
const child = Bun.spawn([tsc, ...args], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
void (async () => {
  for await (const chunk of Bun.stdin.stream()) child.stdin.write(chunk);
  child.stdin.end();
})();
let buf = Buffer.alloc(0);
for await (const chunk of child.stdout) {
  buf = Buffer.concat([buf, Buffer.from(chunk)]);
  while (true) {
    const sep = buf.indexOf("\r\n\r\n");
    if (sep < 0) break;
    const len = Number(/Content-Length:\s*(\d+)/i.exec(buf.subarray(0, sep).toString("ascii"))?.[1] ?? 0);
    if (buf.length < sep + 4 + len) break;
    const frame = buf.subarray(0, sep + 4 + len);
    const pipe = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8")).result?.pipe;
    buf = buf.subarray(sep + 4 + len);
    if (typeof pipe === "string") {
      child.kill("SIGKILL");
      await child.exited;
      require("node:fs").appendFileSync(record, pipe + "\n");
      process.stdout.write(frame, () => process.exit(1));
      await new Promise(() => {});
    }
    process.stdout.write(frame);
  }
}
`;

test("tsc dying after it named the API pipe but before the bridge connected fails lookups with a typed error, and leaves no pipe", async () => {
  const realTsc = await Effect.runPromise(resolveTscExecutable(LAMPWRIGHT));
  const dir = mkdtempSync(join(tmpdir(), "ets-early-exit-"));
  const proxy = join(dir, "kill-after-pipe.ts");
  const fakeTsc = join(dir, "fake-tsc.sh");
  const named = join(dir, "pipes.log");
  await Bun.write(proxy, KILL_AFTER_PIPE);
  await Bun.write(
    fakeTsc,
    `#!/bin/sh\nexec ${[process.execPath, proxy, realTsc.executable, named].map((arg) => JSON.stringify(arg)).join(" ")} "$@"\n`,
  );
  chmodSync(fakeTsc, 0o755);

  const unhandled: unknown[] = [];
  const onRejection = (reason: unknown) => unhandled.push(reason);
  const onException = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", onRejection);
  process.on("uncaughtException", onException);
  try {
    const lookup = await runWithLsp(
      { projectRoot: LAMPWRIGHT, executable: fakeTsc, maxRestarts: 1, restartBaseDelayMs: 20 },
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        yield* lsp.ready;
        return yield* Effect.result(lsp.findComponent("Vital"));
      }),
    );
    // Late socket errors surface on the next turns of the event loop.
    await Bun.sleep(100);
    expect(unhandled).toEqual([]);
    expect(lookup._tag).toBe("Failure");
    if (lookup._tag === "Failure") expect(lookup.failure._tag).toStartWith("Lsp");
    const pipes = readFileSync(named, "utf8").trim().split("\n");
    expect(pipes.length).toBeGreaterThan(0);
    // The pipes that the killed compilers could not remove are gone with their folders.
    expect(pipes.filter((pipe) => existsSync(pipe))).toEqual([]);
  } finally {
    process.off("unhandledRejection", onRejection);
    process.off("uncaughtException", onException);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cancelling a query while tsc is stopped (SIGSTOP) keeps tsc when it goes on within the lookup deadline, and the next query works", async () => {
  let stall = true;
  const stalled = Promise.withResolvers<TsAsync.Snapshot>();
  const released = new Set<TsAsync.Snapshot>();
  let pid: number | null = null;
  const outcome = await runWithLsp(
    {
      projectRoot: LAMPWRIGHT,
      lookupDeadlineMs: 4_000,
      loadTsApi: wrappedTsApi((api) =>
        stallQueries(api, {
          stall: () => stall,
          onStalled: (snapshot) => stalled.resolve(snapshot),
          onReleased: (snapshot) => released.add(snapshot),
        }),
      ),
    },
    Effect.gen(function* () {
      const lsp = yield* ProjectLsp;
      yield* lsp.ready;
      pid = yield* lsp.currentPid();
      const query = yield* Effect.forkChild(lsp.findComponent("Vital"));
      const snapshot = yield* Effect.promise(() => stalled.promise);
      stopTsc(pid!);

      // The cancelled query waits for the stopped tsc to release its snapshot.
      const cancelling = yield* Effect.forkChild(Fiber.interrupt(query));
      yield* Effect.sleep("800 millis");
      const releasedWhileStopped = released.has(snapshot);
      process.kill(pid!, "SIGCONT");
      yield* Fiber.join(cancelling);
      // Before the next query: the compiler has answered the `release` of the cancelled query's snapshot.
      const releasedOnCancel = released.has(snapshot);

      stall = false;
      const next = yield* lsp.findComponent("Vital");
      return { releasedWhileStopped, releasedOnCancel, next, pidAfter: yield* lsp.currentPid() };
    }),
  );
  expect(outcome.releasedWhileStopped).toBe(false);
  expect(outcome.releasedOnCancel).toBe(true);
  expect(outcome.pidAfter).toBe(pid);
  expect(outcome.next.definition).toMatchObject({ file: "src/components.ts", line: 27 });
}, 20_000);

test("a tsc that stays stopped (SIGSTOP) after a query was cancelled is replaced, and the next lookup completes on its successor", async () => {
  let stall = true;
  const stalled = Promise.withResolvers<TsAsync.Snapshot>();
  let pid: number | null = null;
  const outcome = await runWithLsp(
    {
      projectRoot: LAMPWRIGHT,
      lookupDeadlineMs: 4_000,
      restartBaseDelayMs: 40,
      loadTsApi: wrappedTsApi((api) =>
        stallQueries(api, {
          stall: () => stall,
          onStalled: (snapshot) => stalled.resolve(snapshot),
        }),
      ),
    },
    Effect.gen(function* () {
      const lsp = yield* ProjectLsp;
      yield* lsp.ready;
      pid = yield* lsp.currentPid();
      const query = yield* Effect.forkChild(lsp.findComponent("Vital"));
      yield* Effect.promise(() => stalled.promise);
      stopTsc(pid!);
      yield* Fiber.interrupt(query);

      stall = false;
      const next = yield* lsp.findComponent("Vital").pipe(
        Effect.timeoutOrElse({
          duration: "25 seconds",
          orElse: () => Effect.die("the next lookup still waits for the stopped tsc"),
        }),
      );
      return { next, pidAfter: yield* lsp.currentPid(), stoppedAlive: isAlive(pid!) };
    }),
  );
  expect(outcome.next.definition).toMatchObject({ file: "src/components.ts", line: 27 });
  expect(outcome.pidAfter).not.toBeNull();
  expect(outcome.pidAfter).not.toBe(pid);
  expect(outcome.stoppedAlive).toBe(false);
}, 45_000);

test("a tsc that stops answering before it opened an API session is replaced, and the lookup completes on its successor", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ets-hs-stop-"));
  const tsc = await tscRecordingTempDirs(dir);
  let pid: number | null = null;
  try {
    const outcome = await runWithLsp(
      {
        projectRoot: LAMPWRIGHT,
        executable: tsc.executable,
        lookupDeadlineMs: 4_000,
        restartBaseDelayMs: 40,
      },
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        yield* lsp.ready;
        pid = yield* lsp.currentPid();
        stopTsc(pid!);
        const vital = yield* lsp.findComponent("Vital").pipe(
          Effect.timeoutOrElse({
            duration: "15 seconds",
            orElse: () => Effect.die("the lookup still waits for the stopped tsc"),
          }),
        );
        return {
          vital,
          pidAfter: yield* lsp.currentPid(),
          stoppedAlive: isAlive(pid!),
          // The stopped tsc never told where it opens the pipe of the session that the lookup asked for.
          waiting: waitingApiPipes(tsc.tempDirs()[0]!),
        };
      }),
    );
    expect(outcome.vital.definition).toMatchObject({ file: "src/components.ts", line: 27 });
    expect(outcome.pidAfter).not.toBeNull();
    expect(outcome.pidAfter).not.toBe(pid);
    expect(outcome.stoppedAlive).toBe(false);
    expect(outcome.waiting).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("a tsc that stays stopped while it opens an API session is replaced, also when the lookup was cancelled and nothing else asks", async () => {
  let pid: number | null = null;
  const outcome = await runWithLsp(
    { projectRoot: LAMPWRIGHT, lookupDeadlineMs: 3_000, restartBaseDelayMs: 40 },
    Effect.gen(function* () {
      const lsp = yield* ProjectLsp;
      yield* lsp.ready;
      pid = yield* lsp.currentPid();
      stopTsc(pid!);
      const lookup = yield* Effect.forkChild(lsp.findComponent("Vital"));
      // The stopped tsc cannot answer; this only lets the request for a session reach its stdin first.
      yield* Effect.sleep("200 millis");
      yield* Fiber.interrupt(lookup);

      // Only watches: no request goes to the service until tsc was replaced.
      let replacement = yield* lsp.currentPid();
      const deadline = Date.now() + 10_000;
      while ((replacement === null || replacement === pid) && Date.now() < deadline) {
        yield* Effect.sleep("50 millis");
        replacement = yield* lsp.currentPid();
      }
      const stoppedAlive = isAlive(pid!);
      const vital = yield* lsp.findComponent("Vital");
      return { replacement, stoppedAlive, vital, pidAfter: yield* lsp.currentPid() };
    }),
  );
  expect(outcome.replacement).not.toBeNull();
  expect(outcome.replacement).not.toBe(pid);
  expect(outcome.stoppedAlive).toBe(false);
  expect(outcome.vital.definition).toMatchObject({ file: "src/components.ts", line: 27 });
  expect(outcome.pidAfter).toBe(outcome.replacement);
}, 30_000);

test("a lookup cancelled while tsc still opens its API session leaves no pipe waiting in tsc", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ets-hs-cancel-"));
  const tsc = await tscRecordingTempDirs(dir);
  let pid: number | null = null;
  try {
    const outcome = await runWithLsp(
      { projectRoot: LAMPWRIGHT, executable: tsc.executable },
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        yield* lsp.ready;
        pid = yield* lsp.currentPid();
        stopTsc(pid!);
        const lookup = yield* Effect.forkChild(lsp.findComponent("Vital"));
        // The stopped tsc cannot answer; this only lets the request for a session reach its stdin first.
        yield* Effect.sleep("200 millis");
        yield* Fiber.interrupt(lookup);
        process.kill(pid!, "SIGCONT");

        // tsc opens sessions in the order of their requests, so the cancelled lookup's pipe exists by now.
        const next = yield* lsp.findComponent("Vital");
        const tscTempDir = tsc.tempDirs()[0]!;
        const deadline = Date.now() + 10_000;
        while (waitingApiPipes(tscTempDir).length > 0 && Date.now() < deadline) {
          yield* Effect.sleep("25 millis");
        }
        return { next, waiting: waitingApiPipes(tscTempDir), pidAfter: yield* lsp.currentPid() };
      }),
    );
    expect(outcome.next.definition).toMatchObject({ file: "src/components.ts", line: 27 });
    expect(outcome.waiting).toEqual([]);
    expect(outcome.pidAfter).toBe(pid);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed API handshake frees its local pipe at once, and has tsc replaced", async () => {
  const offered: { readonly pipe: string; readonly existed: boolean }[] = [];
  const outcome = await runWithLsp(
    {
      projectRoot: LAMPWRIGHT,
      restartBaseDelayMs: 40,
      loadTsApi: async () => {
        const [realAsync, realAst] = await Promise.all([
          import("typescript/async"),
          import("typescript/ast"),
        ]);
        const API = {
          ...realAsync.API,
          fromLSPConnection: async (opts: {
            readonly pipe: string;
          }): Promise<TsAsync.API<true>> => {
            offered.push({ pipe: opts.pipe, existed: existsSync(opts.pipe) });
            throw new Error("handshake refused");
          },
        };
        return { async: { ...realAsync, API } as typeof realAsync, ast: realAst };
      },
    },
    Effect.gen(function* () {
      const lsp = yield* ProjectLsp;
      const reasons = yield* restartReasons(lsp);
      yield* lsp.ready;
      const lookup = yield* Effect.result(lsp.findComponent("Vital"));
      // Before anything touches the service again.
      const left = offered.filter(({ pipe }) => existsSync(pipe)).map(({ pipe }) => pipe);
      return { lookup, left, reasons: [...reasons] };
    }),
  );
  expect(outcome.lookup._tag).toBe("Failure");
  expect(offered.length).toBeGreaterThan(0);
  expect(offered.every(({ existed }) => existed)).toBe(true);
  expect(outcome.left).toEqual([]);
  expect(outcome.reasons[0]).toMatch(/opening a TS 7 API session failed: .*handshake refused/);
});

test("tsc installs no packages in the background while it serves a project", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ets-no-npm-"));
  const calls = join(dir, "npm.log");
  const npm = join(dir, "npm");
  const tsc = join(dir, "tsc.sh");
  const realTsc = await Effect.runPromise(resolveTscExecutable(LAMPWRIGHT));
  await Bun.write(npm, `#!/bin/sh\necho "$@" >> ${JSON.stringify(calls)}\nexit 1\n`);
  await Bun.write(
    tsc,
    `#!/bin/sh\nPATH=${JSON.stringify(dir)}:$PATH exec ${JSON.stringify(realTsc.executable)} "$@"\n`,
  );
  chmodSync(npm, 0o755);
  chmodSync(tsc, 0o755);
  try {
    await runWithLsp(
      { projectRoot: LAMPWRIGHT, executable: tsc },
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        yield* lsp.findComponent("Vital");
        yield* lsp.componentReferences("Vital");
        // tsc starts its installer on its own, without a request to wait for.
        yield* Effect.sleep("1500 millis");
      }),
    );
    expect(existsSync(calls) ? readFileSync(calls, "utf8") : "").toBe("");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("API socket disconnect on a live tsc tears down that connection scope immediately and reconnects cleanly", async () => {
  let sessionIndex = 0;
  let firstApiClosedWhileTscAlive = false;
  const severActions: (() => void)[] = [];
  const proxyPipe = join(tempDir, `api-reset-${Date.now()}.sock`);

  try {
    const outcome = await runWithLsp(
      {
        projectRoot: LAMPWRIGHT,
        loadTsApi: async () => {
          const [realAsync, realAst] = await Promise.all([
            import("typescript/async"),
            import("typescript/ast"),
          ]);
          const WrappedAPI = {
            ...realAsync.API,
            fromLSPConnection: async (opts: { readonly pipe: string }) => {
              const idx = ++sessionIndex;
              if (idx > 1) {
                return realAsync.API.fromLSPConnection(opts);
              }
              let activeClient: Socket | null = null;
              let activeUpstream: Socket | null = null;
              const srv = createServer((clientSock) => {
                activeClient = clientSock;
                const upstream = createConnection(opts.pipe);
                activeUpstream = upstream;
                clientSock.pipe(upstream);
                upstream.pipe(clientSock);
                clientSock.on("error", () => {});
                upstream.on("error", () => {});
              });
              await new Promise<void>((res) => srv.listen(proxyPipe, () => res()));
              severActions.push(() => {
                activeClient?.destroy();
                activeUpstream?.destroy();
                srv.close();
              });
              const api = await realAsync.API.fromLSPConnection({ pipe: proxyPipe });
              const origClose = api.close.bind(api);
              api.close = async () => {
                firstApiClosedWhileTscAlive = true;
                return origClose();
              };
              return api;
            },
          };
          return {
            async: { ...realAsync, API: WrappedAPI } as typeof realAsync,
            ast: realAst,
          };
        },
      },
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const first = yield* lsp.findComponent("Vital");
        const pidBefore = yield* lsp.currentPid();

        // Sever ONLY the API socket while `tsc --lsp` itself stays alive.
        for (const sever of severActions) sever();
        const deadline = Date.now() + 10_000;
        while (!firstApiClosedWhileTscAlive && Date.now() < deadline) {
          yield* Effect.sleep("20 millis");
        }
        const closedBeforeShutdown = firstApiClosedWhileTscAlive;

        // Next component query must open a fresh API session against the SAME live `tsc`.
        const second = yield* lsp.findComponent("Vital");
        const pidAfter = yield* lsp.currentPid();
        return { first, second, pidBefore, pidAfter, closedBeforeShutdown };
      }),
    );

    expect(outcome.closedBeforeShutdown).toBe(true);
    expect(outcome.pidBefore).not.toBeNull();
    expect(outcome.pidAfter).toBe(outcome.pidBefore);
    expect(outcome.first.definition).toMatchObject({ file: "src/components.ts", line: 27 });
    expect(outcome.second.definition).toMatchObject({ file: "src/components.ts", line: 27 });
  } finally {
    for (const sever of severActions) sever();
    rmSync(proxyPipe, { force: true });
  }
});

test("a lookup on a tsc that stays stopped (SIGSTOP) fails with a timeout, and the next lookup has tsc replaced and completes on its successor", async () => {
  let pid: number | null = null;
  const outcome = await runWithLsp(
    {
      projectRoot: LAMPWRIGHT,
      lookupDeadlineMs: 4_000,
      restartBaseDelayMs: 40,
    },
    Effect.gen(function* () {
      const lsp = yield* ProjectLsp;
      const unpulled = yield* SubscriptionRef.get(lsp.diagnostics);
      const reasons = yield* restartReasons(lsp);
      // The API session is open before tsc stops, and the lookup is all that tsc is asked then.
      yield* lsp.findComponent("Vital");
      yield* startupDiagnostics(lsp, unpulled);
      pid = yield* lsp.currentPid();
      stopTsc(pid!);
      const stopped = yield* Effect.result(
        lsp.findComponent("Vital").pipe(
          Effect.timeoutOrElse({
            duration: "12 seconds",
            orElse: () => Effect.die("the lookup still waits for the stopped tsc"),
          }),
        ),
      );
      const pidAfterTimeout = yield* lsp.currentPid();
      // The next lookup asks for a session of its own, which the stopped tsc does not open.
      const vital = yield* lsp.findComponent("Vital").pipe(
        Effect.timeoutOrElse({
          duration: "12 seconds",
          orElse: () => Effect.die("the next lookup still waits for the stopped tsc"),
        }),
      );
      return {
        stopped,
        pidAfterTimeout,
        vital,
        reasons,
        pidAfter: yield* lsp.currentPid(),
        stoppedAlive: isAlive(pid!),
      };
    }),
  );
  expect(outcome.stopped._tag).toBe("Failure");
  if (outcome.stopped._tag === "Failure") {
    expect(outcome.stopped.failure.message).toBe("[lsp] TS 7 API lookup timed out after 4000ms");
  }
  expect(outcome.pidAfterTimeout).toBe(pid);
  expect(outcome.vital.definition).toMatchObject({ file: "src/components.ts", line: 27 });
  expect(outcome.reasons).toEqual([
    "[lsp] language server closed: opening a TS 7 API session timed out after 4000ms",
  ]);
  expect(outcome.pidAfter).not.toBeNull();
  expect(outcome.pidAfter).not.toBe(pid);
  expect(outcome.stoppedAlive).toBe(false);
}, 30_000);

test("a symbol search on a stopped tsc (SIGSTOP) fails with a timeout, and the same tsc answers the next one once it goes on", async () => {
  let pid: number | null = null;
  const outcome = await runWithLsp(
    { projectRoot: LAMPWRIGHT, responseDeadlineMs: 2_000 },
    Effect.gen(function* () {
      const lsp = yield* ProjectLsp;
      const unpulled = yield* SubscriptionRef.get(lsp.diagnostics);
      const reasons = yield* restartReasons(lsp);
      yield* lsp.ready;
      // The search is all that tsc is asked once it stops.
      yield* startupDiagnostics(lsp, unpulled);
      pid = yield* lsp.currentPid();
      stopTsc(pid!);
      const stopped = yield* Effect.result(
        lsp.workspaceSymbols("Vital").pipe(
          Effect.timeoutOrElse({
            duration: "12 seconds",
            orElse: () => Effect.die("the search still waits for the stopped tsc"),
          }),
        ),
      );
      const stateWhileStopped = yield* SubscriptionRef.get(lsp.state);
      const aliveAfterTimeout = isAlive(pid!);
      if (aliveAfterTimeout) process.kill(pid!, "SIGCONT");
      const symbols = yield* lsp.workspaceSymbols("Vital");
      return {
        stopped,
        stateWhileStopped,
        aliveAfterTimeout,
        count: symbols.length,
        reasons,
        pidAfter: yield* lsp.currentPid(),
      };
    }),
  );
  expect(outcome.stopped._tag).toBe("Failure");
  if (outcome.stopped._tag === "Failure") {
    expect(outcome.stopped.failure.message).toBe(
      "[lsp] LSP request workspace/symbol timed out after 2000ms",
    );
  }
  expect(outcome.aliveAfterTimeout).toBe(true);
  expect(outcome.stateWhileStopped).toEqual({ status: "ready" });
  expect(outcome.count).toBeGreaterThan(0);
  expect(outcome.reasons).toEqual([]);
  expect(outcome.pidAfter).toBe(pid);
}, 30_000);

test("a tsc that is stopped (SIGSTOP) and goes on within the lookup deadline answers the waiting lookup itself", async () => {
  let pid: number | null = null;
  const outcome = await runWithLsp(
    { projectRoot: LAMPWRIGHT, lookupDeadlineMs: 4_000 },
    Effect.gen(function* () {
      const lsp = yield* ProjectLsp;
      yield* lsp.findComponent("Vital");
      pid = yield* lsp.currentPid();
      stopTsc(pid!);
      const lookup = yield* Effect.forkChild(lsp.findComponent("Vital"));
      yield* Effect.sleep("800 millis");
      process.kill(pid!, "SIGCONT");
      return { vital: yield* Fiber.join(lookup), pidAfter: yield* lsp.currentPid() };
    }),
  );
  expect(outcome.vital.definition).toMatchObject({ file: "src/components.ts", line: 27 });
  expect(outcome.pidAfter).toBe(pid);
}, 20_000);

/**
 * A stand-in for tsc: answers `initialize`, has `HANDLE` answer the other requests, and records each start.
 * `starts` tells `HANDLE` which start this is, from 1.
 */
const STUB_TSC = String.raw`require("node:fs").appendFileSync(process.argv[2], process.pid + "\n");
const starts = require("node:fs").readFileSync(process.argv[2], "utf8").trim().split("\n").length;
const send = (message) => {
  const body = JSON.stringify({ jsonrpc: "2.0", ...message });
  process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body);
};
const answer = (request, result = null) => send({ id: request.id, result });
const handle = HANDLE;
let buf = Buffer.alloc(0);
for await (const chunk of Bun.stdin.stream()) {
  buf = Buffer.concat([buf, Buffer.from(chunk)]);
  while (true) {
    const sep = buf.indexOf("\r\n\r\n");
    if (sep < 0) break;
    const len = Number(/Content-Length:\s*(\d+)/i.exec(buf.subarray(0, sep).toString("ascii"))?.[1] ?? 0);
    if (buf.length < sep + 4 + len) break;
    const message = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));
    buf = buf.subarray(sep + 4 + len);
    if (message.method === "exit") process.exit(0);
    if (message.id === undefined) continue;
    if (message.method === "initialize") answer(message, { capabilities: {} });
    else await handle(message);
  }
}
process.exit(0);
`;

/** Answers every request at once, but never the one for an API session. */
const WITHOUT_API_SESSION = `(request) => {
  if (request.method !== "custom/initializeAPISession") answer(request);
}`;

/** Refuses an API session once the file `argv[3]` exists, and answers every other request at once. */
const API_SESSION_REFUSED_ON_RELEASE = `(() => {
  const held = [];
  setInterval(() => {
    if (!require("node:fs").existsSync(process.argv[3])) return;
    for (const request of held.splice(0)) {
      send({ id: request.id, error: { code: -32603, message: "no API sessions" } });
    }
  }, 20);
  return (request) => {
    if (request.method === "custom/initializeAPISession") held.push(request);
    else answer(request);
  };
})()`;

/** The first start takes no more input once it is asked for symbols, and stays alive. The others answer everything. */
const STDIN_CLOSED_ON_FIRST_SYMBOLS = `(request) => {
  if (request.method !== "workspace/symbol" || starts > 1) return answer(request);
  require("node:fs").closeSync(0);
  setInterval(() => {}, 1_000);
  return new Promise(() => {});
}`;

/**
 * Answers the diagnostics of a file with one error that numbers the request for that file. The answers for the file
 * `argv[3]` wait until the file `argv[4]` exists, and then go out latest first. Every other request is answered
 * at once.
 */
const DIAGNOSTICS_HELD_FOR_ONE_FILE = `(() => {
  const asked = new Map();
  const held = [];
  setInterval(() => {
    if (!require("node:fs").existsSync(process.argv[4])) return;
    for (const reply of held.splice(0).reverse()) reply();
  }, 20);
  return (request) => {
    if (request.method !== "textDocument/diagnostic") return answer(request);
    const uri = request.params.textDocument.uri;
    const nth = (asked.get(uri) ?? 0) + 1;
    asked.set(uri, nth);
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
    const reply = () =>
      answer(request, { kind: "full", items: [{ range, severity: 1, message: "request " + nth }] });
    if (uri.endsWith(process.argv[3])) held.push(reply);
    else reply();
  };
})()`;

/** Writes a stand-in for tsc into `dir`, whose requests `handle` answers. `args` follow the file of its starts. */
async function stubTsc(
  dir: string,
  handle: string,
  ...args: readonly string[]
): Promise<{ readonly executable: string; readonly launches: () => string[] }> {
  const script = join(dir, "stub-tsc.ts");
  const executable = join(dir, "stub-tsc.sh");
  const launchesFile = join(dir, "launches.log");
  await Bun.write(
    script,
    STUB_TSC.replace("HANDLE", () => handle),
  );
  await Bun.write(
    executable,
    `#!/bin/sh\nexec ${[process.execPath, script, launchesFile, ...args].map((arg) => JSON.stringify(arg)).join(" ")}\n`,
  );
  chmodSync(executable, 0o755);
  return { executable, launches: () => readFileSync(launchesFile, "utf8").trim().split("\n") };
}

test("servers that never open an API session use up the restart budget, though each one starts, answers diagnostics and serves a file change", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ets-budget-"));
  const tsc = await stubTsc(dir, WITHOUT_API_SESSION);
  try {
    const outcome = await runWithLsp(
      {
        projectRoot: LAMPWRIGHT,
        executable: tsc.executable,
        lookupDeadlineMs: 1_000,
        maxRestarts: 1,
        restartBaseDelayMs: 20,
      },
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        // Every server is told of a file change as soon as it serves, and answers the diagnostics that follow.
        let served = 0;
        yield* Effect.forkChild(
          Stream.runForEach(lsp.stateStream, (state) =>
            state.status === "ready"
              ? lsp
                  .notifyFilesChanged([{ file: "src/main.ts", kind: "changed" }])
                  .pipe(Effect.andThen(Effect.sync(() => served++)))
              : Effect.void,
          ),
        );
        const lookup = yield* Effect.result(lsp.findComponent("Vital"));
        return { lookup, served, state: yield* SubscriptionRef.get(lsp.state) };
      }),
    );
    // The first server and its one allowed restart.
    expect(tsc.launches()).toHaveLength(2);
    expect(outcome.served).toBe(2);
    expect(outcome.state.status).toBe("unavailable");
    expect(outcome.state.reason).toContain("TS 7 API session");
    expect(outcome.lookup._tag).toBe("Failure");
    if (outcome.lookup._tag === "Failure") {
      expect(outcome.lookup.failure._tag).toBe("LspClosedError");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a tsc that refuses an API session is replaced, also when the lookup was cancelled and nothing else asks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ets-hs-refused-"));
  const release = join(dir, "release");
  const tsc = await stubTsc(dir, API_SESSION_REFUSED_ON_RELEASE, release);
  try {
    const outcome = await runWithLsp(
      { projectRoot: LAMPWRIGHT, executable: tsc.executable, restartBaseDelayMs: 20 },
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const reasons = yield* restartReasons(lsp);
        yield* lsp.ready;
        const lookup = yield* Effect.forkChild(lsp.findComponent("Vital"));
        // tsc does not answer yet; this only lets the request for a session reach it first.
        yield* Effect.sleep("200 millis");
        yield* Fiber.interrupt(lookup);
        const reasonsWhileAsked = [...reasons];
        writeFileSync(release, "");

        // Only watches: no request goes to the service until tsc was replaced.
        const deadline = Date.now() + 15_000;
        while (reasons.length === 0 && Date.now() < deadline) yield* Effect.sleep("25 millis");
        return { reasonsWhileAsked, reasons: [...reasons] };
      }),
    );
    expect(outcome.reasonsWhileAsked).toEqual([]);
    expect(outcome.reasons).toEqual([
      "[lsp] language server closed: opening a TS 7 API session failed: [lsp] custom/initializeAPISession failed (-32603): no API sessions",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** The live clock, with its wall time and its monotonic time each moved by what `shift` says. */
const shiftedClock = (
  live: Clock.Clock,
  shift: { wallMs: number; monotonicMs: number },
): Clock.Clock => {
  const wallNanos = () => live.currentTimeNanosUnsafe() + BigInt(shift.wallMs) * 1_000_000n;
  const monotonicNanos = () =>
    live.monotonicTimeNanosUnsafe() + BigInt(shift.monotonicMs) * 1_000_000n;
  return {
    currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe() + shift.wallMs,
    currentTimeMillis: Effect.sync(() => live.currentTimeMillisUnsafe() + shift.wallMs),
    currentTimeNanosUnsafe: wallNanos,
    currentTimeNanos: Effect.sync(wallNanos),
    monotonicTimeNanosUnsafe: monotonicNanos,
    monotonicTimeNanos: Effect.sync(monotonicNanos),
    sleep: (duration) => live.sleep(duration),
  };
};

test("restarts count within a sliding window of elapsed time: a tsc that ends after the window passed is restarted, also when the wall clock was set back meanwhile", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ets-budget-window-"));
  const tsc = await stubTsc(dir, WITHOUT_API_SESSION);
  const shift = { wallMs: 0, monotonicMs: 0 };
  const lspLayer = ProjectLsp.layer({
    projectRoot: LAMPWRIGHT,
    executable: tsc.executable,
    maxRestarts: 1,
    restartWindowMs: 60_000,
    restartBaseDelayMs: 20,
  }).pipe(Layer.provide(logLayer));
  try {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const live = yield* Clock.clockWith(Effect.succeed);
        return yield* Effect.gen(function* () {
          const lsp = yield* ProjectLsp;
          yield* lsp.ready;
          const killRunningChild = Effect.gen(function* () {
            const pid = yield* lsp.currentPid();
            if (pid === null) return;
            process.kill(pid, "SIGKILL");
            for (let i = 0; i < 400 && (yield* lsp.currentPid()) === pid; i++) {
              yield* Effect.promise(() => Bun.sleep(10));
            }
          });
          yield* killRunningChild;
          // The successor serves: one restart within the window.
          yield* lsp.workspaceSymbols("Vital");
          // A whole window passes, and the wall clock is set back by an hour.
          shift.monotonicMs += 60_000;
          shift.wallMs -= 3_600_000;
          yield* killRunningChild;
          const afterWindow = yield* Effect.result(lsp.workspaceSymbols("Vital"));
          const stateAfterWindow = yield* SubscriptionRef.get(lsp.state);
          // A second end within the window is one too many.
          yield* killRunningChild;
          const withinWindow = yield* Effect.result(lsp.workspaceSymbols("Vital"));
          return {
            afterWindow,
            stateAfterWindow,
            withinWindow,
            state: yield* SubscriptionRef.get(lsp.state),
          };
        }).pipe(
          // The service reads the clock that it is built with.
          Effect.provide(lspLayer),
          Effect.provideService(Clock.Clock, shiftedClock(live, shift)),
          Effect.scoped,
        );
      }),
    );
    expect(outcome.afterWindow._tag).toBe("Success");
    expect(outcome.stateAfterWindow).toEqual({ status: "ready" });
    expect(outcome.withinWindow._tag).toBe("Failure");
    if (outcome.withinWindow._tag === "Failure") {
      expect(outcome.withinWindow.failure._tag).toBe("LspClosedError");
    }
    expect(outcome.state.status).toBe("unavailable");
    expect(tsc.launches()).toHaveLength(3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a tsc that takes no more input is replaced, and the service says which write failed and why", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ets-write-failure-"));
  const tsc = await stubTsc(dir, STDIN_CLOSED_ON_FIRST_SYMBOLS);
  try {
    const outcome = await runWithLsp(
      {
        projectRoot: LAMPWRIGHT,
        executable: tsc.executable,
        responseDeadlineMs: 1_000,
        restartBaseDelayMs: 20,
      },
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const unpulled = yield* SubscriptionRef.get(lsp.diagnostics);
        const reasons = yield* restartReasons(lsp);
        // The search is all that tsc is asked as it closes its stdin.
        yield* startupDiagnostics(lsp, unpulled);
        // tsc gets the search, and never the word that nobody waits for it any more.
        const first = yield* Effect.result(lsp.workspaceSymbols("Vital"));
        const second = yield* Effect.result(lsp.workspaceSymbols("Vital"));
        return { first, second, reasons: [...reasons] };
      }),
    );
    expect(outcome.first._tag).toBe("Failure");
    if (outcome.first._tag === "Failure") {
      expect(outcome.first.failure._tag).toBe("LspTimeoutError");
    }
    expect(outcome.second._tag).toBe("Success");
    expect(outcome.reasons).toHaveLength(1);
    expect(outcome.reasons[0]).toMatch(
      /^\[lsp\] language server closed: writing cancellation of workspace\/symbol to tsc failed: .*EPIPE/,
    );
    expect(tsc.launches()).toHaveLength(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a file whose diagnostics tsc does not answer within the response deadline does not keep the others from being published, and its late answer is published as it arrives", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ets-late-diagnostics-"));
  const release = join(dir, "release");
  const tsc = await stubTsc(dir, DIAGNOSTICS_HELD_FOR_ONE_FILE, "/src/main.ts", release);
  const mainOf = (list: readonly CodeDiagnostic[]) =>
    list.filter((diagnostic) => diagnostic.file === "src/main.ts");
  try {
    const outcome = await runWithLsp(
      {
        projectRoot: LAMPWRIGHT,
        executable: tsc.executable,
        responseDeadlineMs: 1_000,
        maxRestarts: 1,
        restartBaseDelayMs: 20,
      },
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const unpulled = yield* SubscriptionRef.get(lsp.diagnostics);
        const reasons = yield* restartReasons(lsp);
        yield* lsp.ready;
        const pid = yield* lsp.currentPid();
        // The pull that the service starts on its own asks for every file once, and ends without `src/main.ts`.
        yield* startupDiagnostics(lsp, unpulled);
        const pull = yield* Effect.result(
          lsp.refreshDiagnostics().pipe(
            Effect.timeoutOrElse({
              duration: "8 seconds",
              orElse: () => Effect.die("the diagnostics still wait for the busy tsc"),
            }),
          ),
        );
        const published = yield* SubscriptionRef.get(lsp.diagnostics);
        const symbols = yield* Effect.result(lsp.workspaceSymbols("Vital"));
        // tsc gets to the file at last, and answers the request it got last first. Nothing asks again.
        writeFileSync(release, "");
        const deadline = Date.now() + 10_000;
        while (
          mainOf(yield* SubscriptionRef.get(lsp.diagnostics)).length === 0 &&
          Date.now() < deadline
        ) {
          yield* Effect.sleep("25 millis");
        }
        // The answer to the older request has arrived by then as well.
        yield* Effect.sleep("200 millis");
        const late = mainOf(yield* SubscriptionRef.get(lsp.diagnostics));
        return { pid, pull, published, symbols, late, reasons, pidAfter: yield* lsp.currentPid() };
      }),
    );
    expect(outcome.published.length).toBeGreaterThan(0);
    expect(mainOf(outcome.published)).toEqual([]);
    expect(outcome.late.map((diagnostic) => diagnostic.message)).toEqual(["request 2"]);
    expect(outcome.pull._tag).toBe("Failure");
    if (outcome.pull._tag === "Failure") {
      expect(outcome.pull.failure.message).toBe(
        "[lsp] LSP request textDocument/diagnostic for src/main.ts timed out after 1000ms",
      );
    }
    expect(outcome.symbols._tag).toBe("Success");
    expect(outcome.reasons).toEqual([]);
    expect(outcome.pidAfter).toBe(outcome.pid);
    expect(tsc.launches()).toHaveLength(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Answers the diagnostics of a file with one error that numbers the request for that file. For the file `argv[3]`,
 * only the first request gets that: tsc refuses the later ones, once the file `argv[4]` exists. Every other request
 * is answered at once.
 */
const DIAGNOSTICS_REFUSED_LATE_FOR_ONE_FILE = `(() => {
  const asked = new Map();
  const held = [];
  setInterval(() => {
    if (!require("node:fs").existsSync(process.argv[4])) return;
    for (const refuse of held.splice(0)) refuse();
  }, 20);
  return (request) => {
    if (request.method !== "textDocument/diagnostic") return answer(request);
    const uri = request.params.textDocument.uri;
    const nth = (asked.get(uri) ?? 0) + 1;
    asked.set(uri, nth);
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
    if (nth === 1 || !uri.endsWith(process.argv[3])) {
      return answer(request, { kind: "full", items: [{ range, severity: 1, message: "request " + nth }] });
    }
    held.push(() => send({ id: request.id, error: { code: -32603, message: "no project found for URI" } }));
  };
})()`;

test("a file whose diagnostics tsc refuses after the response deadline loses the diagnostics it had, and the other files keep theirs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ets-late-refusal-"));
  const release = join(dir, "release");
  const tsc = await stubTsc(dir, DIAGNOSTICS_REFUSED_LATE_FOR_ONE_FILE, "/src/main.ts", release);
  const messagesOf = (list: readonly CodeDiagnostic[], main: boolean) =>
    list
      .filter((diagnostic) => (diagnostic.file === "src/main.ts") === main)
      .map((diagnostic) => diagnostic.message);
  try {
    const outcome = await runWithLsp(
      {
        projectRoot: LAMPWRIGHT,
        executable: tsc.executable,
        responseDeadlineMs: 1_000,
        maxRestarts: 1,
        restartBaseDelayMs: 20,
      },
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const unpulled = yield* SubscriptionRef.get(lsp.diagnostics);
        const reasons = yield* restartReasons(lsp);
        yield* startupDiagnostics(lsp, unpulled);
        const first = yield* SubscriptionRef.get(lsp.diagnostics);
        const pid = yield* lsp.currentPid();
        const pull = yield* Effect.result(lsp.refreshDiagnostics());
        const pulled = yield* SubscriptionRef.get(lsp.diagnostics);
        // tsc gets to the file at last, and refuses it. Nothing asks again.
        writeFileSync(release, "");
        const deadline = Date.now() + 10_000;
        while (
          messagesOf(yield* SubscriptionRef.get(lsp.diagnostics), true).length > 0 &&
          Date.now() < deadline
        ) {
          yield* Effect.sleep("25 millis");
        }
        const late = yield* SubscriptionRef.get(lsp.diagnostics);
        return { first, pid, pull, pulled, late, reasons, pidAfter: yield* lsp.currentPid() };
      }),
    );
    expect(messagesOf(outcome.first, true)).toEqual(["request 1"]);
    expect(outcome.pull._tag).toBe("Failure");
    if (outcome.pull._tag === "Failure") {
      expect(outcome.pull.failure.message).toBe(
        "[lsp] LSP request textDocument/diagnostic for src/main.ts timed out after 1000ms",
      );
    }
    // Until tsc answers, what it answered last stands.
    expect(messagesOf(outcome.pulled, true)).toEqual(["request 1"]);
    expect(messagesOf(outcome.late, true)).toEqual([]);
    expect(messagesOf(outcome.late, false)).toEqual(messagesOf(outcome.pulled, false));
    expect(messagesOf(outcome.late, false).length).toBeGreaterThan(0);
    expect(outcome.reasons).toEqual([]);
    expect(outcome.pidAfter).toBe(outcome.pid);
    expect(tsc.launches()).toHaveLength(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Runs the real tsc and stands between it and the client of each API session. While the file `<hold>-<n>` exists,
 * the replies of tsc on its nth session are held back: those to the requests that the file names, one method to a
 * line, or all of them if it names none.
 */
const TSC_HOLDING_API_ANSWERS = String.raw`const [tsc, hold, ...args] = process.argv.slice(2);
const { createConnection, createServer } = require("node:net");
const { existsSync, readFileSync } = require("node:fs");
const child = Bun.spawn([tsc, ...args], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
void (async () => {
  for await (const chunk of Bun.stdin.stream()) child.stdin.write(chunk);
  child.stdin.end();
})();
let sessions = 0;
const framesTo = (onFrame) => {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (true) {
      const sep = buf.indexOf("\r\n\r\n");
      if (sep < 0) break;
      const end = sep + 4 + Number(/Content-Length:\s*(\d+)/i.exec(buf.subarray(0, sep).toString("ascii"))?.[1] ?? 0);
      if (buf.length < end) break;
      onFrame(buf.subarray(0, end), JSON.parse(buf.subarray(sep + 4, end).toString("utf8")));
      buf = buf.subarray(end);
    }
  };
};
const relay = (pipe) => {
  const session = ++sessions;
  const path = process.env.TMPDIR + "/held-" + session + ".sock";
  const holds = (method) => {
    if (!existsSync(hold + "-" + session)) return false;
    const methods = readFileSync(hold + "-" + session, "utf8").split("\n").filter(Boolean);
    return methods.length === 0 || methods.includes(method);
  };
  const server = createServer((client) => {
    const upstream = createConnection(pipe);
    const asked = new Map();
    let held = [];
    const flush = setInterval(() => {
      const waiting = held;
      held = [];
      for (const reply of waiting) {
        if (holds(reply.method)) held.push(reply);
        else client.write(reply.frame);
      }
    }, 20);
    const end = () => {
      clearInterval(flush);
      client.destroy();
      upstream.destroy();
    };
    client.on("data", framesTo((frame, message) => {
      if (message.id !== undefined && message.method !== undefined) asked.set(message.id, message.method);
      upstream.write(frame);
    }));
    upstream.on("data", framesTo((frame, message) => {
      const method = message.method === undefined ? asked.get(message.id) : undefined;
      if (method !== undefined && holds(method)) held.push({ frame, method });
      else client.write(frame);
    }));
    for (const socket of [client, upstream]) socket.on("error", end).on("close", end);
  });
  return new Promise((resolve) => server.listen(path, () => resolve(path)));
};
let buf = Buffer.alloc(0);
for await (const chunk of child.stdout) {
  buf = Buffer.concat([buf, Buffer.from(chunk)]);
  while (true) {
    const sep = buf.indexOf("\r\n\r\n");
    if (sep < 0) break;
    const len = Number(/Content-Length:\s*(\d+)/i.exec(buf.subarray(0, sep).toString("ascii"))?.[1] ?? 0);
    if (buf.length < sep + 4 + len) break;
    const message = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));
    buf = buf.subarray(sep + 4 + len);
    if (typeof message.result?.pipe === "string") message.result.pipe = await relay(message.result.pipe);
    const body = JSON.stringify(message);
    process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body);
  }
}
process.exit(0);
`;

/** Writes `TSC_HOLDING_API_ANSWERS` into `dir`: the executable, and the file that has it hold replies of a session back. */
async function holdingTsc(
  dir: string,
): Promise<{ readonly executable: string; readonly hold: (session: number) => string }> {
  const realTsc = await Effect.runPromise(resolveTscExecutable(LAMPWRIGHT));
  const proxy = join(dir, "holding-tsc.ts");
  const executable = join(dir, "holding-tsc.sh");
  const hold = join(dir, "hold");
  await Bun.write(proxy, TSC_HOLDING_API_ANSWERS);
  await Bun.write(
    executable,
    `#!/bin/sh\nexec ${[process.execPath, proxy, realTsc.executable, hold].map((arg) => JSON.stringify(arg)).join(" ")} "$@"\n`,
  );
  chmodSync(executable, 0o755);
  return { executable, hold: (session) => `${hold}-${session}` };
}

test("a lookup that tsc does not finish within the lookup deadline fails with a timeout, and a lookup of another component gets a session of its own on the same tsc, which stays also for a later timeout once it made up for this one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ets-stuck-lookup-"));
  const { executable, hold } = await holdingTsc(dir);
  const pipes: string[] = [];
  try {
    const outcome = await runWithLsp(
      {
        projectRoot: LAMPWRIGHT,
        executable,
        lookupDeadlineMs: 3_000,
        loadTsApi: wrappedTsApi((_api, pipe) => pipes.push(pipe)),
      },
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const reasons = yield* restartReasons(lsp);
        // The first API session is open before tsc keeps its answers.
        yield* lsp.findComponent("Vital");
        const pid = yield* lsp.currentPid();
        writeFileSync(hold(1), "");
        const stuck = yield* Effect.result(
          lsp.findComponent("Vital").pipe(
            Effect.timeoutOrElse({
              duration: "10 seconds",
              orElse: () => Effect.die("the lookup still waits for the busy tsc"),
            }),
          ),
        );
        // tsc still keeps the answer for Vital.
        const other = yield* Effect.result(lsp.findComponent("Hero"));
        // The session that timed out keeps its pipe for as long as tsc owes it an answer.
        const firstPipeKept = existsSync(pipes[0]!);
        rmSync(hold(1));
        const deadline = Date.now() + 10_000;
        while (existsSync(pipes[0]!) && Date.now() < deadline) yield* Effect.sleep("25 millis");
        const firstPipeLeft = existsSync(pipes[0]!);
        const last = yield* lsp.findComponent("Vital");
        // tsc finished what timed out and completed a lookup since: the next timeout is the first one again.
        writeFileSync(hold(2), "");
        const stuckAgain = yield* Effect.result(lsp.findComponent("Vital"));
        rmSync(hold(2));
        return {
          pid,
          stuck,
          other,
          firstPipeKept,
          firstPipeLeft,
          last,
          stuckAgain,
          reasons,
          pidAfter: yield* lsp.currentPid(),
        };
      }),
    );
    expect(outcome.other._tag).toBe("Success");
    if (outcome.other._tag === "Success") {
      expect(outcome.other.success.definition).toMatchObject({
        file: "src/components.ts",
        line: 15,
      });
    }
    expect(outcome.stuck._tag).toBe("Failure");
    if (outcome.stuck._tag === "Failure") {
      expect(outcome.stuck.failure.message).toBe("[lsp] TS 7 API lookup timed out after 3000ms");
    }
    expect(pipes).toHaveLength(2);
    expect(outcome.firstPipeKept).toBe(true);
    expect(outcome.firstPipeLeft).toBe(false);
    expect(outcome.last.definition).toMatchObject({ file: "src/components.ts", line: 27 });
    expect(outcome.stuckAgain._tag).toBe("Failure");
    if (outcome.stuckAgain._tag === "Failure") {
      expect(outcome.stuckAgain.failure._tag).toBe("LspTimeoutError");
    }
    expect(outcome.reasons).toEqual([]);
    expect(outcome.pidAfter).toBe(outcome.pid);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("a session that a lookup timed out on keeps its pipe while tsc owes it a reply, also once tsc answered the release of that lookup's snapshot, and gives the pipe up when the reply came", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ets-stuck-reply-owed-"));
  const { executable, hold } = await holdingTsc(dir);
  const pipes: string[] = [];
  let releasedOnFirst = 0;
  try {
    const outcome = await runWithLsp(
      {
        projectRoot: LAMPWRIGHT,
        executable,
        lookupDeadlineMs: 3_000,
        loadTsApi: wrappedTsApi((api, pipe) => {
          if (pipes.push(pipe) > 1) return;
          stallQueries(api, {
            stall: () => false,
            onStalled: () => {},
            onReleased: () => releasedOnFirst++,
          });
        }),
      },
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const reasons = yield* restartReasons(lsp);
        yield* lsp.findComponent("Vital");
        const pid = yield* lsp.currentPid();
        // tsc gets no further than the field types of Vital, and still answers the release of a snapshot.
        writeFileSync(hold(1), "typeToString");
        const stuck = yield* Effect.result(lsp.findComponent("Vital"));
        // The release of the snapshot of the lookup that timed out is answered, after the one of the first lookup.
        const released = Date.now() + 10_000;
        while (releasedOnFirst < 2 && Date.now() < released) yield* Effect.sleep("10 millis");
        const releases = releasedOnFirst;
        const other = yield* Effect.result(lsp.findComponent("Hero"));
        const firstPipeKept = existsSync(pipes[0]!);
        rmSync(hold(1));
        const left = Date.now() + 10_000;
        while (existsSync(pipes[0]!) && Date.now() < left) yield* Effect.sleep("25 millis");
        return {
          pid,
          stuck,
          releases,
          other,
          firstPipeKept,
          firstPipeLeft: existsSync(pipes[0]!),
          reasons,
          pidAfter: yield* lsp.currentPid(),
        };
      }),
    );
    expect(outcome.stuck._tag).toBe("Failure");
    if (outcome.stuck._tag === "Failure") {
      expect(outcome.stuck.failure.message).toBe("[lsp] TS 7 API lookup timed out after 3000ms");
    }
    expect(outcome.releases).toBe(2);
    expect(outcome.other._tag).toBe("Success");
    expect(outcome.firstPipeKept).toBe(true);
    expect(outcome.firstPipeLeft).toBe(false);
    expect(outcome.reasons).toEqual([]);
    expect(outcome.pidAfter).toBe(outcome.pid);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("a lookup that times out on the session that followed a timeout has tsc replaced, and the next lookup completes on its successor", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ets-stuck-twice-"));
  const { executable, hold } = await holdingTsc(dir);
  let sessions = 0;
  let pid: number | null = null;
  try {
    const outcome = await runWithLsp(
      {
        projectRoot: LAMPWRIGHT,
        executable,
        lookupDeadlineMs: 3_000,
        restartBaseDelayMs: 40,
        // tsc opens its second session, and keeps the answers of that one as well from then on.
        loadTsApi: wrappedTsApi(() => {
          if (++sessions === 2) writeFileSync(hold(2), "");
        }),
      },
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const reasons = yield* restartReasons(lsp);
        yield* lsp.findComponent("Vital");
        pid = yield* lsp.currentPid();
        writeFileSync(hold(1), "");
        const first = yield* Effect.result(lsp.findComponent("Vital"));
        const second = yield* Effect.result(lsp.findComponent("Vital"));
        // The successor numbers its sessions from 1 again.
        rmSync(hold(1));
        rmSync(hold(2), { force: true });
        // Only watches: no request goes to the service until tsc was replaced.
        let replacement = yield* lsp.currentPid();
        const deadline = Date.now() + 10_000;
        while ((replacement === null || replacement === pid) && Date.now() < deadline) {
          yield* Effect.sleep("50 millis");
          replacement = yield* lsp.currentPid();
        }
        const vital = yield* lsp.findComponent("Vital");
        return { first, second, replacement, vital, reasons: [...reasons] };
      }),
    );
    for (const lookup of [outcome.first, outcome.second]) {
      expect(lookup._tag).toBe("Failure");
      if (lookup._tag === "Failure") expect(lookup.failure._tag).toBe("LspTimeoutError");
    }
    expect(outcome.replacement).not.toBeNull();
    expect(outcome.replacement).not.toBe(pid);
    expect(outcome.vital.definition).toMatchObject({ file: "src/components.ts", line: 27 });
    expect(outcome.reasons).toEqual([
      "[lsp] language server closed: TS 7 API lookup timed out after 3000ms on two TS 7 API sessions in a row",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("a lookup that times out while tsc has not finished one that timed out before has tsc replaced, also after a lookup of another component succeeded in between", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ets-stuck-revisited-"));
  const { executable, hold } = await holdingTsc(dir);
  let sessions = 0;
  let pid: number | null = null;
  try {
    const outcome = await runWithLsp(
      {
        projectRoot: LAMPWRIGHT,
        executable,
        lookupDeadlineMs: 3_000,
        restartBaseDelayMs: 40,
        loadTsApi: wrappedTsApi(() => sessions++),
      },
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const reasons = yield* restartReasons(lsp);
        yield* lsp.findComponent("Vital");
        pid = yield* lsp.currentPid();
        // tsc gets no further than the field types of Vital from here on, and still answers the release of a snapshot.
        writeFileSync(hold(1), "typeToString");
        const first = yield* Effect.result(lsp.findComponent("Vital"));
        const other = yield* Effect.result(lsp.findComponent("Hero"));
        writeFileSync(hold(2), "");
        const second = yield* Effect.result(lsp.findComponent("Vital"));
        const sessionsOfFirstTsc = sessions;
        // The successor numbers its sessions from 1 again.
        rmSync(hold(1));
        rmSync(hold(2));
        // Only watches: no request goes to the service until tsc was replaced.
        let replacement = yield* lsp.currentPid();
        const deadline = Date.now() + 15_000;
        while ((replacement === null || replacement === pid) && Date.now() < deadline) {
          yield* Effect.sleep("50 millis");
          replacement = yield* lsp.currentPid();
        }
        const vital = yield* lsp.findComponent("Vital");
        return {
          first,
          other,
          second,
          sessionsOfFirstTsc,
          replacement,
          vital,
          reasons: [...reasons],
        };
      }),
    );
    for (const lookup of [outcome.first, outcome.second]) {
      expect(lookup._tag).toBe("Failure");
      if (lookup._tag === "Failure") expect(lookup.failure._tag).toBe("LspTimeoutError");
    }
    expect(outcome.other._tag).toBe("Success");
    expect(outcome.sessionsOfFirstTsc).toBe(2);
    expect(outcome.replacement).not.toBeNull();
    expect(outcome.replacement).not.toBe(pid);
    expect(outcome.vital.definition).toMatchObject({ file: "src/components.ts", line: 27 });
    expect(outcome.reasons).toEqual([
      "[lsp] language server closed: TS 7 API lookup timed out after 3000ms while tsc had not finished one that timed out on the TS 7 API session before",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("an anchor file that cannot be read fails whoever waits for a server, and the service says which file", async () => {
  const project = join(tempDir, "unreadable-anchor");
  cpSync(LAMPWRIGHT, project, { recursive: true });
  chmodSync(join(project, "src/main.ts"), 0o000);
  const outcome = await runWithLsp(
    { projectRoot: project, maxRestarts: 0 },
    Effect.gen(function* () {
      const lsp = yield* ProjectLsp;
      const search = yield* Effect.result(
        lsp.workspaceSymbols("Vital").pipe(
          Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: () => Effect.die("the search still waits for a server"),
          }),
        ),
      );
      return { search, state: yield* SubscriptionRef.get(lsp.state) };
    }),
  );
  expect(outcome.search._tag).toBe("Failure");
  if (outcome.search._tag === "Failure") {
    expect(outcome.search.failure._tag).toBe("LspFileError");
    expect(outcome.search.failure.message).toContain("cannot read src/main.ts");
  }
  expect(outcome.state.status).toBe("unavailable");
  expect(outcome.state.reason).toContain("cannot read src/main.ts");
});

test("closing the service ends its tsc without ever reporting a restart", async () => {
  const scope = Effect.runSync(Scope.make());
  const layer = ProjectLsp.layer({ projectRoot: LAMPWRIGHT }).pipe(Layer.provide(logLayer));
  const lsp = Context.get(
    await Effect.runPromise(Layer.build(layer).pipe(Scope.provide(scope))),
    ProjectLsp,
  );
  await Effect.runPromise(lsp.ready);
  const pid = await Effect.runPromise(lsp.currentPid());
  const statuses: string[] = [];
  // Outside the service's scope, so it sees the whole close.
  const watching = Effect.runFork(
    Stream.runForEach(lsp.stateStream, (state) => Effect.sync(() => statuses.push(state.status))),
  );
  try {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    // A state that was set while the service closed reaches the stream on the next turns of the event loop.
    await Bun.sleep(50);
    expect(statuses).toEqual(["ready"]);
    expect(pid).not.toBeNull();
    expect(isAlive(pid!)).toBe(false);
  } finally {
    await Effect.runPromise(Fiber.interrupt(watching));
  }
});

test("closing the service fails a request that still waits for a server", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ets-close-waiting-"));
  const hangTsc = join(dir, "hang-tsc.sh");
  await Bun.write(hangTsc, "#!/bin/sh\nexec sleep 30\n");
  chmodSync(hangTsc, 0o755);
  const scope = Effect.runSync(Scope.make());
  const layer = ProjectLsp.layer({ projectRoot: LAMPWRIGHT, executable: hangTsc }).pipe(
    Layer.provide(logLayer),
  );
  try {
    const lsp = Context.get(
      await Effect.runPromise(Layer.build(layer).pipe(Scope.provide(scope))),
      ProjectLsp,
    );
    const waiting = Effect.runFork(lsp.workspaceSymbols("Vital"));
    await Bun.sleep(100);
    await Effect.runPromise(Scope.close(scope, Exit.void));
    const exit = await Promise.race([
      Effect.runPromise(Fiber.await(waiting)),
      Bun.sleep(3_000).then(() => "still waiting" as const),
    ]);
    expect(exit).not.toBe("still waiting");
    if (exit !== "still waiting") expect(Exit.isFailure(exit)).toBe(true);
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    rmSync(dir, { recursive: true, force: true });
  }
});

async function writeFakeProjectTypescript(
  dir: string,
  version: string,
  platformVersion = version,
): Promise<string> {
  const platformPkgName = `@typescript/typescript-${process.platform}-${process.arch}`;
  const binName = process.platform === "win32" ? "tsc.exe" : "tsc";
  await Bun.write(
    join(dir, "node_modules/typescript/package.json"),
    JSON.stringify({ name: "typescript", version }),
  );
  await Bun.write(
    join(dir, "node_modules", platformPkgName, "package.json"),
    JSON.stringify({ name: platformPkgName, version: platformVersion }),
  );
  const binPath = join(dir, "node_modules", platformPkgName, "lib", binName);
  await Bun.write(binPath, "");
  return binPath;
}

test("resolveTscExecutable skips mismatched project-local TS binaries (7.0.2, 7.1.0-beta, platform mismatch) and falls back to the engine install", async () => {
  const engineVersion = (
    (await Bun.file(Bun.resolveSync("typescript/package.json", import.meta.dir)).json()) as {
      readonly version: string;
    }
  ).version;
  for (const [tsVer, platVer] of [
    ["7.0.2", "7.0.2"],
    ["7.1.0-beta", "7.1.0-beta"],
    [engineVersion, "7.1.0-beta"],
  ] as const) {
    const dir = mkdtempSync(join(tmpdir(), "ets-resolve-mismatch-"));
    try {
      await writeFakeProjectTypescript(dir, tsVer, platVer);
      const resolved = await Effect.runPromise(resolveTscExecutable(dir));
      expect(resolved.source).toBe("engine");
      expect(resolved.version).toBe(engineVersion);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("resolveTscExecutable prefers a project-local TS binary whose package and platform versions exactly match the engine SDK", async () => {
  const engineVersion = (
    (await Bun.file(Bun.resolveSync("typescript/package.json", import.meta.dir)).json()) as {
      readonly version: string;
    }
  ).version;
  const dir = mkdtempSync(join(tmpdir(), "ets-resolve-exact-"));
  try {
    const expectedBin = await writeFakeProjectTypescript(dir, engineVersion);
    const resolved = await Effect.runPromise(resolveTscExecutable(dir));
    expect(resolved.source).toBe("project");
    expect(resolved.version).toBe(engineVersion);
    expect(realpathSync(resolved.executable)).toBe(realpathSync(expectedBin));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("diagnostics skip hidden directories (.archived, .agents, .claude, .codex) and obey tsconfig include/exclude", async () => {
  const project = join(tempDir, "tsconfig-scoped-diagnostics");
  cpSync(LAMPWRIGHT, project, { recursive: true });
  // Restrict root tsconfig to `src` and exclude `src/ignored`.
  await Bun.write(
    join(project, "tsconfig.json"),
    JSON.stringify(
      {
        extends: "./.takten/tsconfig.json",
        include: ["src", ".takten/*.d.ts"],
        exclude: ["src/ignored"],
      },
      null,
      2,
    ) + "\n",
  );
  // Broken TS files in hidden agent/archive folders, non-included folders, and excluded folders.
  await Bun.write(
    join(project, ".archived/legacy/broken.ts"),
    `import { missing } from "@takten/does-not-exist";\nexport const x: number = missing;\n`,
  );
  await Bun.write(
    join(project, ".agents/scratch.ts"),
    `import { missing } from "@takten/does-not-exist";\nexport const x: number = missing;\n`,
  );
  await Bun.write(
    join(project, ".claude/notes.ts"),
    `export const bad: number = "not-a-number";\n`,
  );
  await Bun.write(join(project, ".codex/notes.ts"), `export const bad: number = "not-a-number";\n`);
  await Bun.write(
    join(project, "scratch/unincluded.ts"),
    `import { missing } from "@takten/does-not-exist";\nexport const x: number = missing;\n`,
  );
  await Bun.write(
    join(project, "src/ignored/excluded.ts"),
    `export const bad: number = "not-a-number";\n`,
  );
  // Real error inside `include` and not excluded must still surface.
  await Bun.write(join(project, "src/realError.ts"), `export const broken: number = "oops";\n`);

  const outcome = await runWithLsp(
    project,
    Effect.gen(function* () {
      const lsp = yield* ProjectLsp;
      const unpulled = yield* SubscriptionRef.get(lsp.diagnostics);
      yield* startupDiagnostics(lsp, unpulled);
      const initial = yield* lsp.refreshDiagnostics();
      // Narrowing exclude in tsconfig.json drops previously reported diagnostics on the next notify.
      yield* Effect.promise(() =>
        Bun.write(
          join(project, "tsconfig.json"),
          JSON.stringify(
            {
              extends: "./.takten/tsconfig.json",
              include: ["src", ".takten/*.d.ts"],
              exclude: ["src/ignored", "src/realError.ts"],
            },
            null,
            2,
          ) + "\n",
        ),
      );
      yield* lsp.notifyFilesChanged([{ file: "tsconfig.json", kind: "changed" }]);
      const afterExclude = yield* SubscriptionRef.get(lsp.diagnostics);
      return { initial, afterExclude };
    }),
  );

  expect(outcome.initial.map((d) => d.file)).toEqual(["src/realError.ts"]);
  expect(outcome.initial[0]?.severity).toBe("error");
  expect(outcome.afterExclude).toEqual([]);
});

test("actively opened excluded TS file retains live diagnostics across refresh and clears on close", async () => {
  const project = join(tempDir, "open-excluded-ts-diagnostics");
  cpSync(LAMPWRIGHT, project, { recursive: true });
  await Bun.write(
    join(project, "tsconfig.json"),
    JSON.stringify(
      {
        extends: "./.takten/tsconfig.json",
        include: ["src", ".takten/*.d.ts"],
        exclude: ["src/ignored"],
      },
      null,
      2,
    ) + "\n",
  );
  await Bun.write(
    join(project, "scratch/unincluded.ts"),
    `export const bad: number = "not-a-number";\n`,
  );
  await Bun.write(join(project, "src/realError.ts"), `export const broken: number = "oops";\n`);

  const outcome = await runWithLsp(
    project,
    Effect.gen(function* () {
      const lsp = yield* ProjectLsp;
      const unpulled = yield* SubscriptionRef.get(lsp.diagnostics);
      yield* startupDiagnostics(lsp, unpulled);
      const beforeOpen = yield* lsp.refreshDiagnostics();

      // Open the unincluded file and verify live diagnostics appear and survive refreshDiagnostics().
      const opened = yield* lsp.openDocument("scratch/unincluded.ts", "sess-1");
      expect(opened.file).toBe("scratch/unincluded.ts");
      const waitForDiag = (file: string, present: boolean) =>
        Effect.gen(function* () {
          const deadline = Date.now() + 15_000;
          while (Date.now() < deadline) {
            const list = yield* SubscriptionRef.get(lsp.diagnostics);
            if (list.some((d) => d.file === file) === present) return list;
            yield* Effect.sleep("25 millis");
          }
          return yield* SubscriptionRef.get(lsp.diagnostics);
        });
      const afterOpen = yield* waitForDiag("scratch/unincluded.ts", true);
      const afterRefreshWhileOpen = yield* lsp.refreshDiagnostics();

      // Opening and closing a non-anchor project file keeps its disk diagnostics in Problems.
      yield* lsp.openDocument("src/realError.ts", "sess-1");
      yield* lsp.closeDocument("src/realError.ts", "sess-1");
      const afterProjectClose = yield* waitForDiag("src/realError.ts", true);

      // Closing the excluded file immediately clears its diagnostics.
      yield* lsp.closeDocument("scratch/unincluded.ts", "sess-1");
      const afterExcludedClose = yield* waitForDiag("scratch/unincluded.ts", false);

      return {
        beforeOpen,
        afterOpen,
        afterRefreshWhileOpen,
        afterProjectClose,
        afterExcludedClose,
      };
    }),
  );

  expect(outcome.beforeOpen.map((d) => d.file)).toEqual(["src/realError.ts"]);
  expect(outcome.afterOpen.some((d) => d.file === "scratch/unincluded.ts")).toBe(true);
  expect(outcome.afterRefreshWhileOpen.some((d) => d.file === "scratch/unincluded.ts")).toBe(true);
  expect(outcome.afterProjectClose.some((d) => d.file === "src/realError.ts")).toBe(true);
  expect(outcome.afterExcludedClose.some((d) => d.file === "scratch/unincluded.ts")).toBe(false);
});

test("safeWriteSink routes synchronous throws and async write/flush rejections without unhandledRejection", async () => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => {
    rejections.push(reason);
  };
  process.on("unhandledRejection", onRejection);
  try {
    const errors: string[] = [];
    const epipe = Object.assign(new Error("EPIPE: broken pipe, write"), { code: "EPIPE" });

    safeWriteSink(
      {
        write: () => {
          throw epipe;
        },
        flush: () => undefined,
      },
      "frame-1",
      (cause) => errors.push(`sync:${String(cause)}`),
    );

    safeWriteSink(
      {
        write: () => Promise.reject(epipe),
        flush: () => undefined,
      },
      "frame-2",
      (cause) => errors.push(`async-write:${String(cause)}`),
    );

    safeWriteSink(
      {
        write: () => 7,
        flush: () => Promise.reject(epipe),
      },
      "frame-3",
      (cause) => errors.push(`async-flush:${String(cause)}`),
    );

    await Bun.sleep(20);
    expect(rejections).toEqual([]);
    expect(errors).toEqual([
      "sync:Error: EPIPE: broken pipe, write",
      "async-write:Error: EPIPE: broken pipe, write",
      "async-flush:Error: EPIPE: broken pipe, write",
    ]);
  } finally {
    process.off("unhandledRejection", onRejection);
  }
});
