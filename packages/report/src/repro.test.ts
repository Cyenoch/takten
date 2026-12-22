import { expect, test } from "bun:test";
import { packState, bytesToBase64, recordingToBytes, type Recording } from "@takten/replay";
import {
  buildReproduction,
  readReplaySource,
  reportToBytes,
  reproGaps,
  decodeTaktenReproRecording,
  parseTaktenRepro,
  serializeTaktenRepro,
  type ReproV2,
} from "./index";

const recording: Recording = {
  formatVersion: 3,
  contentHash: "docs",
  codeHash: "code",
  layoutHash: "layout",
  seed: 7,
  stepRate: 60,
  firstStep: 0,
  initialHash: 1,
  state: null,
  inputs: [{ name: "move", byteLength: 1 }],
  steps: [
    { input: new Uint8Array([1]), hash: 2 },
    { input: new Uint8Array([2]), hash: 3 },
  ],
};
function fixture(source = recording): ReproV2 {
  return {
    kind: "takten-repro",
    formatVersion: 2,
    selection: "original",
    sceneFile: "room.scene",
    launch: { intent: "project", kind: "layout", file: "room.scene" },
    seed: source.seed,
    stepRate: source.stepRate,
    contentHash: source.contentHash,
    codeHash: source.codeHash,
    layoutHash: source.layoutHash,
    firstStep: 0,
    currentStep: 1,
    endStep: 2,
    originalFirstStep: 0,
    originalEndStep: 2,
    truncation: [],
    masterInputs: {
      inputs: source.inputs,
      initialHash: source.initialHash,
      stepCount: source.steps.length,
      dataBase64: bytesToBase64(recordingToBytes(source)),
      truncated: false,
    },
    initialScenePatch: { fieldEdits: [], entityOps: [] },
    stepOverrides: [],
    environment: {
      platformTarget: "web-editor",
      engineVersion: "takten-0.1",
      multiplayerMode: "solo",
      runEnv: { mode: "sandbox", rpcBackend: "schema-mock" },
    },
    sandbox: { changes: [], observations: [] },
    evidence: { phase: "step", gaps: [] },
    diagnostics: { fault: null, recentLogs: [], recentNetworkCalls: [], truncated: false },
  };
}

test("an original and a self-contained attempt retain cursor and suffix, with distinct boundary evidence", () => {
  const original = fixture();
  const edited: ReproV2 = {
    ...original,
    selection: "attempt",
    evidence: { phase: "boundary", hashes: [1, 42, 47], gaps: [] },
    stepOverrides: [{ step: 1, entity: "hero", component: "Transform2D", field: "x", value: 321 }],
  };
  for (const bundle of [original, edited]) {
    const copy = parseTaktenRepro(serializeTaktenRepro(bundle));
    expect(copy).toEqual(bundle);
    expect(decodeTaktenReproRecording(copy)).toEqual(recording);
  }
  for (const patch of [
    { formatVersion: 42 },
    { currentStep: 3 },
    { firstStep: 2 },
    { endStep: 1 },
    { masterInputs: { ...original.masterInputs, stepCount: 1 } },
    { seed: 9 },
    { layoutHash: "other" },
  ]) {
    expect(() => parseTaktenRepro(JSON.stringify({ ...original, ...patch }))).toThrow();
  }
});

test("legacy edits, removed suffixes and missing service results have located coverage gaps", () => {
  const original = fixture();
  const legacy = {
    ...original,
    formatVersion: 1,
    masterInputs: { ...original.masterInputs, truncated: true },
    endStep: 5,
    stepOverrides: [{ step: 1, entity: "hero", component: "Transform2D", field: "x", value: 321 }],
  };
  const parsed = readReplaySource(new TextEncoder().encode(JSON.stringify(legacy)));
  if (parsed.kind !== "repro") throw new Error("missing bundle");
  expect(parsed.recording.steps).toHaveLength(2);
  expect(reproGaps(parsed.bundle, parsed.recording)).toEqual([
    { step: 1, reason: expect.stringContaining("edit") },
    { step: 3, reason: expect.stringContaining("suffix") },
  ]);
  expect(readReplaySource(recordingToBytes(recording)).recording).toEqual(recording);
  const report = { recording, buildId: "b", error: null, device: {}, log: [], failingInput: null };
  expect(readReplaySource(reportToBytes(report))).toMatchObject({ kind: "report", report });
  expect(() => parseTaktenRepro(JSON.stringify({ ...legacy, currentStep: 3 }))).toThrow(/cursor/);
});

test("unsafe allocations are rejected even when a compact recording repeats input bytes", () => {
  const source = { ...recording, inputs: [{ name: "move", byteLength: 999999999 }] };
  expect(() => recordingToBytes(source)).toThrow(/limit/);
  const bytes = recordingToBytes(recording);
  new DataView(bytes.buffer).setUint32(bytes.length - 16, 0xffffffff, true);
  expect(() => readReplaySource(bytes)).toThrow(/step count/);
});

test("export keeps cursor 42, chooses complete checkpoint 40 and reports a minimum size", () => {
  const input = {
    ...recording,
    inputs: [{ name: "move", byteLength: 200 }],
    steps: Array.from({ length: 50 }, (_, i) => ({
      input: new Uint8Array(200).fill(i),
      hash: i + 1,
    })),
  };
  const details = {
    ...fixture(input),
    currentStep: 42,
    selection: "attempt" as const,
    evidence: {
      phase: "boundary" as const,
      hashes: [1, ...input.steps.map((s) => s.hash)],
      gaps: [],
    },
    stepOverrides: [12, 45].map((step) => ({
      step,
      entity: "hero",
      component: "Transform2D",
      field: "x",
      value: 321,
    })),
  };
  const trimmed = buildReproduction(input, details, {
    maxBytes: 5000,
    checkpointAtOrBefore: () => ({
      step: 40,
      state: packState(new Uint8Array(8)),
      initialHash: 40,
      sandbox: { through: 40, storage: { progress: "4" }, entities: [] },
    }),
  });
  expect(trimmed).toMatchObject({
    firstStep: 40,
    currentStep: 42,
    endStep: 50,
    checkpoint: { through: 40 },
    truncation: ["prefix"],
  });
  expect(trimmed.stepOverrides.map((op) => op.step)).toEqual([45]);
  expect(() => buildReproduction(input, details, { maxBytes: 21 })).toThrow(
    /budget 21 bytes, minimum required/,
  );
});

test("redaction removes protected simulation evidence and records the affected boundary", () => {
  const details = {
    ...fixture(),
    sandbox: {
      changes: [
        {
          step: 1,
          key: "save",
          from: null,
          to: JSON.stringify({ nested: { password: "secretvalue" } }),
        },
      ],
      observations: [],
    },
  };
  const result = buildReproduction(recording, details);
  expect(JSON.stringify(result)).not.toContain("secretvalue");
  expect(reproGaps(result, recording)).toEqual([
    { step: 1, reason: "protected storage change omitted" },
  ]);
});
