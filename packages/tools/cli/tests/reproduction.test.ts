import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { recordingFromBytes, type Recording } from "@takten/replay";
import { buildReproduction, type ReproV2 } from "@takten/report";
import { cliIn, SCENE } from "./testbed";

let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "takten-reproduction-"));
});
afterAll(async () => {
  await rm(temp, { recursive: true, force: true });
});
const { engine, succeed, newProject } = cliIn(() => temp);

function details(file: string, direct = false) {
  return {
    sceneFile: file,
    launch: { kind: "layout", file, intent: direct ? "direct" : "project" },
    selection: "original",
    currentStep: 66,
    initialScenePatch: { entityOps: [], fieldEdits: [] },
    stepOverrides: [],
    sandbox: { changes: [], observations: [] },
    evidence: { phase: "step", gaps: [] },
    environment: {
      engineVersion: "takten-0.1",
      runEnv: { mode: "sandbox", rpcBackend: "schema-mock" },
      multiplayerMode: "solo",
      platformTarget: "headless",
    },
    diagnostics: { fault: null, recentLogs: [], recentNetworkCalls: [], truncated: false },
  } as const;
}
async function check(project: string, bundle: ReproV2 | object) {
  const path = join(temp, "checked.takten-repro");
  await Bun.write(path, JSON.stringify(bundle));
  const result = await engine("replay", path, project, "--source", "disk", "--json");
  expect(result.stdout).toContain('"ok"');
  return { code: result.code, ...JSON.parse(result.stdout) };
}

test("Lampwright normal and direct runs retain the cursor at 66 and verify through 71", async () => {
  const root = resolve(import.meta.dir, "../../../../examples/lampwright");
  const file = "scenes/cellar.scene";
  const initial = [];
  for (const direct of [false, true]) {
    const path = join(temp, "lamp.replay");
    await succeed(
      "run",
      root,
      "--steps",
      "71",
      "--record",
      path,
      "--source",
      "disk",
      ...(direct ? ["--scene", file] : []),
    );
    const recording = recordingFromBytes(await Bun.file(path).bytes());
    initial.push(recording.initialHash);
    const repro = buildReproduction(recording, details(file, direct));
    const result = await check(root, repro);
    expect(result).toMatchObject({
      code: 0,
      ok: true,
      result: {
        verdict: "verified",
        currentStep: 66,
        endStep: 71,
        checked: { from: 0, through: 71 },
        finalHash: recording.steps[70]!.hash,
      },
    });
    expect(await check(root, { ...repro, formatVersion: 1 })).toMatchObject({
      code: 0,
      result: { verdict: "verified" },
    });
  }
  expect(initial[0]).not.toEqual(initial[1]);
}, 90000);

test("CLI reports bad input, a gap, a changed value, an invalid field and a mismatch with distinct locations", async () => {
  const project = await newProject("repro");
  const path = join(temp, "blank.replay");
  await succeed("run", project, "--steps", "71", "--record", path);
  const source = recordingFromBytes(await Bun.file(path).bytes());
  const write = (recording: Recording) => buildReproduction(recording, details(SCENE));
  const repro = write(source);
  expect(await check(project, { ...repro, endStep: 999 })).toMatchObject({
    code: 1,
    ok: false,
    result: { verdict: "invalid", checked: null },
  });
  expect(
    await check(project, {
      ...repro,
      evidence: { phase: "step", gaps: [{ step: 20, reason: "missing service response" }] },
    }),
  ).toMatchObject({ code: 1, result: { verdict: "incomplete", step: 20 } });
  const steps = source.steps.map((entry, index) => (index === 23 ? { ...entry, hash: 0 } : entry));
  expect(await check(project, write({ ...source, steps }))).toMatchObject({
    code: 1,
    result: { verdict: "diverged", step: 23, expectedHash: 0, actualHash: source.steps[23]!.hash },
  });
  const attempt = {
    ...repro,
    selection: "attempt",
    evidence: { phase: "boundary", hashes: [source.initialHash], gaps: [] },
  };
  const patch = { entity: "player", component: "Transform2D", field: "x", value: 321, file: SCENE };
  const edited = await check(project, {
    ...attempt,
    initialScenePatch: { entityOps: [], fieldEdits: [patch] },
  });
  expect(edited).toMatchObject({ code: 1, result: { verdict: "initial-mismatch", step: 0 } });
  expect(edited.result.actualHash).not.toBe(source.initialHash);
  const invalid = await check(project, {
    ...attempt,
    stepOverrides: [{ ...patch, field: "missing", step: 12 }],
  });
  expect(invalid).toMatchObject({ code: 1, result: { verdict: "invalid" } });
  expect(invalid.result.summary).toContain("boundary 12");
}, 90000);
