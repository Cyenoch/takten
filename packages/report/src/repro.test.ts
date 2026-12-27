import { expect, test } from "bun:test";
import {
  packState,
  bytesToBase64,
  recordingToBytes,
  recordingToJson,
  type Recording,
} from "@takten/replay";
import {
  buildReproduction,
  MAX_REPRO_BYTES,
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
  const inline = {
    ...legacy,
    masterInputs: {
      inputs: recording.inputs,
      initialHash: recording.initialHash,
      truncated: true,
      steps: [
        { step: 0, inputHex: "01", hash: 2 },
        { step: 1, inputHex: "02", hash: 3 },
      ],
    },
  };
  expect(readReplaySource(new TextEncoder().encode(JSON.stringify(inline))).recording).toEqual(
    recording,
  );
  const report = { recording, buildId: "b", error: null, device: {}, log: [], failingInput: null };
  expect(readReplaySource(reportToBytes(report))).toMatchObject({ kind: "report", report });
  expect(() => parseTaktenRepro(JSON.stringify({ ...legacy, currentStep: 3 }))).toThrow(/cursor/);
});

test("recording size must match its declared inputs and encoded step count", () => {
  const source = { ...recording, inputs: [{ name: "move", byteLength: 999999999 }] };
  expect(() => recordingToBytes(source)).toThrow(/expected 999999999 input bytes, got 1/);
  const bytes = recordingToBytes(recording);
  new DataView(bytes.buffer).setUint32(bytes.length - 16, 0xffffffff, true);
  expect(() => readReplaySource(bytes)).toThrow(/step count/);
  const raw = JSON.parse(recordingToJson(recording));
  raw.inputs[0].byteLength = 999999999;
  expect(() => readReplaySource(new TextEncoder().encode(JSON.stringify(raw)))).toThrow(
    /step 0: input must be 999999999 bytes/,
  );
});

for (const count of [760_000, 1_000_001]) {
  test(`raw JSON preserves all ${count} input frames through the replay source reader`, () => {
    const frame = { input: new Uint8Array([7]), hash: 0xffffffff };
    const steps = Array.from({ length: count }, () => frame);
    const bytes = new TextEncoder().encode(recordingToJson({ ...recording, steps }));
    const source = readReplaySource(bytes);
    expect(source.kind).toBe("recording");
    expect(source.recording.steps.length).toBe(count);
    expect(source.recording.steps.at(-1)).toEqual(frame);
    expect(source.recording.steps.at(-1)!.input).toBe(source.recording.steps[0]!.input);
  });
}

test("tagged reproductions enforce byte, structure and key checks through both readers", () => {
  const { kind, ...bundle } = fixture();
  const inputs = [
    [{ sceneFile: "x".repeat(MAX_REPRO_BYTES) }, /JSON exceeds/],
    [{ extra: JSON.parse("[".repeat(33) + "0" + "]".repeat(33)) }, /JSON structure/],
    [{ extra: { constructor: "unsafe" } }, /unsafe JSON key/],
  ] as const;
  for (const [patch, error] of inputs) {
    const text = JSON.stringify({ ...bundle, ...patch, kind });
    expect(() => parseTaktenRepro(text)).toThrow(error);
    expect(() => readReplaySource(new TextEncoder().encode(text))).toThrow(error);
  }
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
