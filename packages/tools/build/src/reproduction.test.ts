import { expect, test } from "bun:test";
import { reproScene } from "./runtime/runHashes";

test("a legacy title and an explicit room preserve distinct startup intent", () => {
  const room = "scenes/cellar.scene";
  const request = (hash: string) =>
    reproScene({
      ...portable(record(start(), 1)),
      formatVersion: 1,
      sceneFile: room,
      contentHash: hash,
    });
  expect(request("docs")).toBeUndefined();
  expect(request("docs@" + room)).toBe(room);
});

import { createApp, type App } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  buildScene,
  ComponentRegistry,
  enterScene,
  parseDocument,
  provideScenes,
  sceneEntity,
  scenesPlugin,
} from "@takten/scene";
import { ChildOf, Transform2D, transformPlugin } from "@takten/transform";
import { replayPlugin } from "@takten/replay";
import { applyReproInitial, applyReproBoundary } from "./runtime/reproPatch";
import { resolveEntityByKey } from "./runtime/entityRef";
const file = "room.scene";
const registry = new ComponentRegistry().register(Transform2D, { fields: { y: { state: true } } });
const resolveAsset = () => 0;
function start(failAt?: number): App {
  const doc = parseDocument(
    JSON.stringify({ entities: { hero: { Transform2D: { x: 10 } }, gone: { Transform2D: {} } } }),
    file,
    registry,
  );
  const scene = buildScene(file, { documents: new Map([[file, doc]]), registry });
  const builder = createApp({ maxEntities: 24, seed: 1, rollback: true })
    .use(scenesPlugin)
    .use(transformPlugin)
    .use(replayPlugin);
  if (failAt !== undefined)
    builder.system("update", "fail", (app) => () => {
      if (app.stepIndex === failAt) throw new Error("failed");
    });
  const app = buildTestApp(builder);
  provideScenes(app, [scene], { resolveAsset });
  enterScene(app.world, file);
  app.world.flush();
  return app;
}
const create = (entity: string, parent?: string) => ({
  kind: "create" as const,
  entity,
  file,
  ...(parent && { parent }),
  components: { Transform2D: {} },
});
const edit = { entity: "hero", component: "Transform2D", field: "x", value: 321, file };
const changes = {
  formatVersion: 2 as const,
  firstStep: 0,
  initialScenePatch: {
    fieldEdits: [edit],
    entityOps: [
      create("child", "parent"),
      create("parent"),
      { kind: "delete" as const, file, entity: "gone" },
    ],
  },
  stepOverrides: [{ ...edit, step: 12, value: 888 }],
  sandbox: { changes: [], observations: [] },
};

test("a staged attempt resolves a child and a deletion, then applies its override exactly at 12", () => {
  const app = start();
  const { world } = app;
  const hero = sceneEntity(world, "hero")!;
  applyReproInitial(app, changes, registry, resolveAsset);
  expect(world.get(hero, Transform2D).x).toBe(321);
  expect(sceneEntity(world, "gone")).toBeUndefined();
  expect(world.getTarget(resolveEntityByKey(world, "child")!, ChildOf)).toBe(
    resolveEntityByKey(world, "parent")!,
  );
  applyReproBoundary(app, changes, 11, registry);
  expect(world.get(hero, Transform2D).x).toBe(321);
  applyReproBoundary(app, changes, 12, registry);
  expect(world.get(hero, Transform2D).x).toBe(888);
});

test("bad patches fail with a location and leave the original World intact", () => {
  for (const [patch, why] of [
    [{ entityOps: [create("a", "b"), create("b", "a")], fieldEdits: [] }, /cycle.*a/],
    [
      { ...changes.initialScenePatch, fieldEdits: [{ ...edit, lifetime: 123456 }] },
      /hero.*lifetime/,
    ],
    [
      { ...changes.initialScenePatch, fieldEdits: [{ ...edit, field: "unknown" }] },
      /hero.*unknown/,
    ],
    [{ ...changes.initialScenePatch, fieldEdits: [{ ...edit, field: "y" }] }, /hero.*state/],
  ] as const) {
    const app = start();
    const before = app.world.stateHash();
    expect(() =>
      applyReproInitial(app, { ...changes, initialScenePatch: patch }, registry, resolveAsset),
    ).toThrow(why);
    expect(app.world.stateHash()).toBe(before);
  }
});

import { createSandboxStorage } from "@takten/platform";
import { createReproServices } from "./runtime/reproServices";
import { Effect } from "effect";
import { buildReproduction, type ReproV2 } from "@takten/report";
import { layoutHash, packState, type Recording } from "@takten/replay";
import { verifyReproduction } from "./runtime/reproduction";

const hashes = { contentHash: "docs", codeHash: "code" };
function record(app: App, count: number): Recording {
  const initialHash = app.world.stateHash();
  const steps = Array.from({ length: count }, () => {
    app.step();
    return { input: new Uint8Array(), hash: app.world.stateHash() };
  });
  return {
    formatVersion: 3,
    ...hashes,
    layoutHash: layoutHash(app),
    seed: 1,
    stepRate: 60,
    firstStep: 0,
    initialHash,
    state: null,
    inputs: [],
    steps,
  };
}
function portable(recording: Recording, overrides: Partial<ReproV2> = {}) {
  return buildReproduction(recording, {
    selection: "original",
    launch: { intent: "project", kind: "layout", file },
    sceneFile: file,
    currentStep: recording.steps.length,
    initialScenePatch: { fieldEdits: [], entityOps: [] },
    stepOverrides: [],
    environment: {
      engineVersion: "takten-0.1",
      platformTarget: "headless",
      runEnv: { mode: "sandbox", rpcBackend: "schema-mock" },
      multiplayerMode: "solo",
    },
    sandbox: { changes: [], observations: [] },
    evidence: { phase: "step", gaps: [] },
    diagnostics: { fault: null, recentLogs: [], recentNetworkCalls: [], truncated: false },
    ...overrides,
  });
}

test("storage respects edited keys at 20 and recorded service reads rewind with the sandbox", async () => {
  const app = start();
  const storage = createSandboxStorage({ initial: { key: "edited" } });
  app.sandbox.register(storage);
  const recording = record(start(), 24);
  const bundle = portable(recording, {
    sandbox: {
      changes: [
        { step: 20, key: "key", from: null, to: "stale" },
        { step: 20, key: "second", from: null, to: "recorded" },
      ],
      observations: [{ step: 20, method: "GET", path: "/points", statusCode: 200, data: "42" }],
    },
  });
  applyReproBoundary(app, bundle, 19, registry, storage);
  expect(storage.entries().has("second")).toBe(false);
  applyReproBoundary(app, bundle, 20, registry, storage);
  expect(Object.fromEntries(storage.entries())).toEqual({ key: "edited", second: "recorded" });
  const services = createReproServices(bundle, () => 20);
  app.sandbox.register(services.participant);
  const at20 = app.sandbox.captureAll();
  for (let i = 0; i < 2; i++) {
    const got = await Effect.runPromise(services.httpSend({ url: "/points" }));
    expect(got.data).toBe("42");
    app.sandbox.restoreAll(at20);
  }
  const failed = await Effect.runPromiseExit(services.httpSend({ method: "POST", url: "/write" }));
  expect(failed._tag).toBe("Failure");
  expect(services.gap()?.step).toBe(20);
  expect(
    verifyReproduction(start(), { inputs: [] }, { kind: "repro", recording, bundle }, hashes, {
      serviceGap: services.gap,
    }),
  ).toMatchObject({ verdict: "incomplete", step: 20 });
});

test("the verifier distinguishes setup, the initial boundary and raw input step 23", () => {
  const recording = record(start(), 30);
  const check = (source: Recording) =>
    verifyReproduction(
      start(),
      { inputs: [] },
      { kind: "repro", recording: source, bundle: portable(source) },
      hashes,
    );
  expect(check(recording)).toMatchObject({
    verdict: "verified",
    checked: { from: 0, through: 30 },
  });
  expect(check({ ...recording, layoutHash: "other" })).toMatchObject({
    verdict: "incompatible",
    field: "layoutHash",
    checked: null,
  });
  expect(check({ ...recording, initialHash: 0 })).toMatchObject({
    verdict: "initial-mismatch",
    step: 0,
  });
  const changed = recording.steps.map((entry, index) =>
    index === 23 ? { ...entry, hash: 0 } : entry,
  );
  expect(check({ ...recording, steps: changed })).toMatchObject({
    verdict: "diverged",
    step: 23,
    expectedHash: 0,
    actualHash: recording.steps[23]!.hash,
  });
});

test("checkpoint 40 already includes initial operations, storage and overrides through 40", () => {
  const app = start();
  const recording = record(app, 40);
  const original = portable(recording);
  const bytes = app.world.snapshot();
  const initialHash = app.world.stateHash();
  const checkpoint = { through: 40, storage: { key: "before" }, entities: [] };
  const retained = { ...recording, firstStep: 40, state: packState(bytes), initialHash, steps: [] };
  const bundle = buildReproduction(
    retained,
    {
      ...original,
      selection: "attempt",
      initialScenePatch: changes.initialScenePatch,
      stepOverrides: [{ ...edit, step: 40 }],
      sandbox: {
        changes: [{ step: 40, key: "key", from: "before", to: "after" }],
        observations: [],
      },
      evidence: { phase: "boundary", hashes: [initialHash], gaps: [] },
    },
    { retained: checkpoint, originalFirstStep: 0 },
  );
  const fresh = start();
  const storage = createSandboxStorage();
  const result = verifyReproduction(
    fresh,
    { inputs: [] },
    { kind: "repro", recording: retained, bundle },
    hashes,
    { registry, storage },
  );
  expect(result).toMatchObject({ verdict: "verified", checked: { from: 40, through: 40 } });
  expect(storage.entries().get("key")).toBe("before");
  expect(fresh.world.stateHash()).toBe(initialHash);
  expect(
    verifyReproduction(
      start(),
      { inputs: [] },
      { kind: "repro", recording: retained, bundle },
      hashes,
      { through: 39 },
    ),
  ).toMatchObject({ verdict: "invalid", checked: null });
});

test("a candidate crash after an intentional change is reported even when hashes differ", () => {
  const original = record(start(), 12);
  const recording = {
    ...original,
    steps: original.steps.map((step, i) => (i === 1 ? { ...step, hash: step.hash ^ 1 } : step)),
  };
  const bundle = portable(recording);
  expect(
    verifyReproduction(start(5), { inputs: [] }, { kind: "repro", recording, bundle }, hashes, {
      continueAfterDivergence: true,
    }),
  ).toMatchObject({ verdict: "invalid", summary: expect.stringContaining("failed") });
});

test("a later simulation error preserves the earliest missing evidence", () => {
  const recording = record(start(), 6);
  const bundle = portable(recording, {
    evidence: { phase: "step", gaps: [{ step: 3, reason: "missing observation" }] },
  });
  expect(
    verifyReproduction(start(5), { inputs: [] }, { kind: "repro", recording, bundle }, hashes, {
      continueAfterDivergence: true,
    }),
  ).toMatchObject({
    verdict: "incomplete",
    step: 3,
    checked: { from: 0, through: 2 },
  });
});

test("a failing input reproduces only the recorded fault at its attempted step", () => {
  const recording = record(start(), 3);
  const fault = { step: 4, restoredStep: 3, message: "failed" };
  const diagnostics = { fault, recentLogs: [], recentNetworkCalls: [], truncated: false };
  const bundle = portable(recording, {
    diagnostics,
    evidence: { phase: "step", gaps: [], failingInput: "" },
  });
  const source = { kind: "repro" as const, recording, bundle };
  expect(verifyReproduction(start(3), { inputs: [] }, source, hashes)).toMatchObject({
    verdict: "reproduced-fault",
    step: 4,
    checked: { from: 0, through: 3 },
  });
  expect(verifyReproduction(start(), { inputs: [] }, source, hashes)).toMatchObject({
    verdict: "diverged",
    step: 4,
  });
  const missing = portable(recording, { diagnostics });
  expect(
    verifyReproduction(start(3), { inputs: [] }, { ...source, bundle: missing }, hashes),
  ).toMatchObject({ verdict: "incomplete", step: 4 });
});
