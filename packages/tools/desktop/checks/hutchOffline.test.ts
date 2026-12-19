import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";

import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";

import { CACHE } from "../src/toolchain/cache";
import { toolchain } from "../src/toolchain/digests";
import { hutchHome, installed } from "../src/toolchain/hutch";
import { evaluateToolRuns, formatTestCaseId, parseToolTestRun, runToolTests } from "./hutchOffline";

const tempRoot = await mkdtemp(`${tmpdir()}/takten-desktop-step8-`);
afterAll(() => rm(tempRoot, { recursive: true }));

const junit = (
  cases: readonly { file: string; name: string; classname?: string; fail?: boolean }[],
  overrides?: { tests?: number; failures?: number; errors?: number; skipped?: number },
) => {
  const failures = overrides?.failures ?? cases.filter((entry) => entry.fail).length;
  const tests = overrides?.tests ?? cases.length;
  const errorsAttr = overrides?.errors !== undefined ? ` errors="${overrides.errors}"` : "";
  const skippedAttr = ` skipped="${overrides?.skipped ?? 0}"`;
  const body = cases
    .map(({ file, name, classname = "", fail }) =>
      fail
        ? `<testcase name="${name}" classname="${classname}" file="${file}"><failure message="boom">boom</failure></testcase>`
        : `<testcase name="${name}" classname="${classname}" file="${file}" />`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="bun test" tests="${tests}" failures="${failures}"${errorsAttr}${skippedAttr}>\n${body}\n</testsuites>`;
};

const cachedBun144 = async (): Promise<string | undefined> => {
  const tools = await Effect.runPromise(toolchain);
  const place = installed(tools);
  const candidate = `${hutchHome(CACHE, tools)}/${place.bun}/${place.bunFile}`;
  return (await Bun.file(candidate).exists()) ? candidate : undefined;
};

test("shared failures and exit 17 with a failing JUnit report both fail step 8 with JUnit cases listed", async () => {
  const xml = junit([
    { file: "/repo/tools/a.test.ts", name: "works", fail: true },
    { file: "/repo/tools/b.test.ts", name: "other" },
  ]);
  const ours = await Effect.runPromise(
    parseToolTestRun({
      bun: "bun-1.4.5",
      exitCode: 1,
      junitXml: xml,
      baseDir: "/repo/tools",
    }),
  );
  const theirs = await Effect.runPromise(
    parseToolTestRun({
      bun: "bun-1.4.4",
      exitCode: 17,
      junitXml: xml,
      baseDir: "/repo/tools",
    }),
  );
  const result = evaluateToolRuns(ours, theirs);
  expect(result.ok).toBe(false);
  expect(result.problems.join("\n")).toContain("a.test.ts :: works");
  expect(result.problems.join("\n")).toContain("exit 17");
});

test("step 8 rejects a count mismatch or any failure on either Bun version", async () => {
  const cleanTwo = await Effect.runPromise(
    parseToolTestRun({
      bun: "bun-1.4.5",
      exitCode: 0,
      junitXml: junit([
        { file: "/repo/tools/a.test.ts", name: "first" },
        { file: "/repo/tools/b.test.ts", name: "second" },
      ]),
      baseDir: "/repo/tools",
    }),
  );
  const cleanOne = await Effect.runPromise(
    parseToolTestRun({
      bun: "bun-1.4.4",
      exitCode: 0,
      junitXml: junit([{ file: "/repo/tools/a.test.ts", name: "first" }]),
      baseDir: "/repo/tools",
    }),
  );
  const failingSecond = await Effect.runPromise(
    parseToolTestRun({
      bun: "bun-1.4.4",
      exitCode: 1,
      junitXml: junit([
        { file: "/repo/tools/a.test.ts", name: "first" },
        { file: "/repo/tools/b.test.ts", name: "second", fail: true },
      ]),
      baseDir: "/repo/tools",
    }),
  );

  const countMismatch = evaluateToolRuns(cleanTwo, cleanOne);
  expect(countMismatch.ok).toBe(false);
  expect(countMismatch.problems.join("\n")).toContain("test count mismatch");

  const oneFailed = evaluateToolRuns(cleanTwo, failingSecond);
  expect(oneFailed.ok).toBe(false);
  expect(oneFailed.problems.join("\n")).toContain("b.test.ts :: second");

  expect(evaluateToolRuns(cleanTwo, cleanTwo).ok).toBe(true);
});

test("exit status and JUnit report consistency are strictly enforced", async () => {
  const mismatchExit = await Effect.runPromise(
    Effect.flip(
      parseToolTestRun({
        bun: "bun-1.4.4",
        exitCode: 1,
        junitXml: junit([{ file: "/repo/tools/a.test.ts", name: "ok" }]),
        baseDir: "/repo/tools",
      }),
    ),
  );
  expect(mismatchExit.message).toContain("disagrees with its JUnit report");

  const unattributed = await Effect.runPromise(
    Effect.flip(
      parseToolTestRun({
        bun: "bun-1.4.4",
        exitCode: 1,
        junitXml: junit(
          [
            { file: "/repo/tools/a.test.ts", name: "ok" },
            { file: "/repo/tools/b.test.ts", name: "ok2" },
          ],
          { failures: 1, errors: 1 },
        ),
        baseDir: "/repo/tools",
      }),
    ),
  );
  expect(unattributed.message).toContain("unattributed");
});

test("a 1.4.4-only file load error fails step 8 even when another test fails on both versions", async () => {
  const bun144 = await cachedBun144();
  if (!bun144) return;

  const runWithCrash = async (bun: string, target: string, report: string, crash: boolean) => {
    const previous = process.env.CRASH_ON_144_LOAD;
    if (crash) process.env.CRASH_ON_144_LOAD = "1";
    else delete process.env.CRASH_ON_144_LOAD;
    try {
      return await Effect.runPromise(
        Effect.exit(runToolTests(bun, target, report).pipe(Effect.provide(BunServices.layer))),
      );
    } finally {
      if (previous === undefined) delete process.env.CRASH_ON_144_LOAD;
      else process.env.CRASH_ON_144_LOAD = previous;
    }
  };

  // Case A: clean on `ours`, file load error only on Bun 1.4.4 (between-test error not recorded in JUnit).
  const cleanThenCrash = `${tempRoot}/load-error-144-only`;
  await mkdir(cleanThenCrash, { recursive: true });
  await Bun.write(
    `${cleanThenCrash}/ok.test.ts`,
    `import { expect, test } from "bun:test";\ntest("ok", () => { expect(1).toBe(1); });\n`,
  );
  await Bun.write(
    `${cleanThenCrash}/only144.test.ts`,
    `import { expect, test } from "bun:test";
if (process.env.CRASH_ON_144_LOAD === "1" && Bun.version === "1.4.4") {
  throw new Error("1.4.4-only module load error");
}
test("loads cleanly without crash", () => { expect(true).toBe(true); });
`,
  );

  const oursA = await runWithCrash(
    process.execPath,
    cleanThenCrash,
    `${tempRoot}/load-a-ours.xml`,
    false,
  );
  expect(oursA._tag).toBe("Success");
  if (oursA._tag === "Success") {
    expect(oursA.value.exitCode).toBe(0);
    expect(oursA.value.total).toBe(2);
  }

  const theirsA = await runWithCrash(bun144, cleanThenCrash, `${tempRoot}/load-a-theirs.xml`, true);
  expect(theirsA._tag).toBe("Failure");
  if (theirsA._tag === "Failure") {
    expect(String(theirsA.cause)).toContain("disagrees with its JUnit report");
  }

  // Case B: shared failure on both versions plus a 1.4.4-only top-level file load error (no tests in that file).
  const sharedPlusCrash = `${tempRoot}/shared-plus-144-load-error`;
  await mkdir(sharedPlusCrash, { recursive: true });
  await Bun.write(
    `${sharedPlusCrash}/shared.test.ts`,
    `import { expect, test } from "bun:test";\ntest("shared fail", () => { expect(1).toBe(2); });\n`,
  );
  await Bun.write(
    `${sharedPlusCrash}/boom144.test.ts`,
    `if (process.env.CRASH_ON_144_LOAD === "1" && Bun.version === "1.4.4") {
  throw new Error("1.4.4-only load error alongside shared failure");
}
`,
  );

  const oursB = await runWithCrash(
    process.execPath,
    sharedPlusCrash,
    `${tempRoot}/load-b-ours.xml`,
    false,
  );
  const theirsB = await runWithCrash(
    bun144,
    sharedPlusCrash,
    `${tempRoot}/load-b-theirs.xml`,
    true,
  );
  expect(oursB._tag).toBe("Success");
  expect(theirsB._tag).toBe("Success");
  if (oursB._tag === "Success" && theirsB._tag === "Success") {
    const evalB = evaluateToolRuns(oursB.value, theirsB.value);
    expect(evalB.ok).toBe(false);
    expect(evalB.problems.join("\n")).toContain("shared.test.ts :: shared fail");
  }
});

test("test logs mimicking Bun summary lines do not affect JUnit parsing on real Bun runs", async () => {
  const fixture = `${tempRoot}/noisy-fixture`;
  await mkdir(fixture, { recursive: true });
  await Bun.write(
    `${fixture}/noisy.test.ts`,
    `import { expect, test } from "bun:test";
test("logs fake summary", () => {
  console.log(" 2 pass\\n 0 fail\\n 1 error\\n");
  console.error(" 99 pass\\n 5 fail\\n 2 errors\\n");
  expect(1).toBe(1);
});
`,
  );

  const bun144 = await cachedBun144();
  const buns = [process.execPath, ...(bun144 ? [bun144] : [])];
  const runs = [];
  for (const [index, bun] of buns.entries()) {
    const run = await Effect.runPromise(
      runToolTests(bun, fixture, `${tempRoot}/noisy-${index}.xml`).pipe(
        Effect.provide(BunServices.layer),
      ),
    );
    expect(run.total).toBe(1);
    expect(run.pass).toBe(1);
    expect(run.fail).toBe(0);
    expect(run.skipped).toBe(0);
    expect(run.exitCode).toBe(0);
    expect(run.failing.size).toBe(0);
    runs.push(run);
  }
  if (runs.length === 2) {
    expect(evaluateToolRuns(runs[0]!, runs[1]!).ok).toBe(true);
  }
});

test("top-level file crash never passes, via exit-code consistency or attributed JUnit failure", async () => {
  const fixture = `${tempRoot}/crash-fixture`;
  await mkdir(fixture, { recursive: true });
  await Bun.write(
    `${fixture}/good.test.ts`,
    `import { expect, test } from "bun:test";\ntest("ok", () => { expect(1).toBe(1); });\n`,
  );
  await Bun.write(`${fixture}/bad.test.ts`, `throw new Error("top-level boom");\n`);

  const outcome = await Effect.runPromise(
    Effect.exit(runToolTests(process.execPath, fixture, `${tempRoot}/crash.xml`)).pipe(
      Effect.provide(BunServices.layer),
    ),
  );
  if (outcome._tag === "Failure") {
    expect(String(outcome.cause)).toContain("disagrees with its JUnit report");
    return;
  }
  // Bun 1.5 attributes a top-level crash as a failing JUnit testcase instead of only changing the exit code.
  expect(outcome.value.exitCode).not.toBe(0);
  expect(outcome.value.fail).toBeGreaterThan(0);
  expect([...outcome.value.failing.values()].map(formatTestCaseId)).toContain(
    "bad.test.ts :: (unhandled error)",
  );
});
