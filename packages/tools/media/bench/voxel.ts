// bun packages/tools/media/bench/voxel.ts [workload] [samples]
// Each workload runs in a fresh process. Keep raw timings in stdout (one JSON row per process).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { cpus, release, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@takten/tools-host";
import {
  createVoxel,
  editVoxel,
  evaluateVoxel,
  readVoxel,
  replayVoxel,
  voxelDiff,
  voxelStroke,
  type VoxelDocument,
  type VoxelOperation,
  type VoxelPoint,
} from "@takten/voxel";
import { voxelKind } from "@takten/voxel/authoring";
import { meshVoxel, VoxelLimitError } from "@takten/voxel/mesh";
import { deliverModel, voxelSource } from "../src/models/deliver";
import { encodeVoxel } from "../src/models/voxelGlb";
import { validateModelBytes } from "../src/models/profile";

const sizes = [32, 64, 128];
const workloads = [
  ...sizes.flatMap((size) => ["solid", "shell", "paint"].map((name) => name + size)),
  "slices128",
  "fragments128",
  "reject128",
  "fit64",
  "cancel64",
  "stroke32",
  "stroke64",
  "stages64",
  "live64",
  "tools64",
];
const workload = process.argv[2] ?? "";
if (!workload) {
  for (const name of workloads) {
    const child = Bun.spawnSync([process.execPath, import.meta.path, name], {
      stdout: "inherit",
      stderr: "inherit",
    });
    assert.equal(child.exitCode, 0, name);
  }
  process.exit(0);
}
assert(workloads.includes(workload), "Expected one of " + workloads.join(", "));
const size = sizes.find((n) => workload.endsWith(String(n)))!;
const strokes = workload.startsWith("stroke");
const samples = Number(process.argv[3] ?? (strokes ? 200 : workload === "cancel64" ? 50 : 30));
assert(Number.isSafeInteger(samples) && samples > 0 && samples <= 1000);
const model = "bench.voxel";
const warmups = 5;
const origin: VoxelPoint = [0, 0, 0];
const extent: VoxelPoint = [size, size, size];

function lantern(): VoxelOperation[] {
  const ops: VoxelOperation[] = [];
  function box(id: string, min: VoxelPoint, max: VoxelPoint, color?: string) {
    ops.push({
      id,
      shape: { kind: "box", min, max },
      ...(color ? { action: "add", color } : { action: "cut" }),
    });
  }
  box("base", [6, 0, 6], [58, 8, 58], "slate");
  box("rim", [8, 8, 8], [56, 10, 56], "clay");
  box("glass", [12, 10, 12], [52, 44, 52], "gold");
  box("left", [8, 10, 8], [12, 44, 56], "ink");
  box("right", [52, 10, 8], [56, 44, 56], "ink");
  box("cap", [6, 44, 6], [58, 48, 58], "slate");
  box("handle", [20, 48, 28], [44, 64, 36], "ink");
  box("opening", [24, 48, 28], [40, 60, 36]);
  // Recesses in the bottom face give the fitter a real geometry reduction.
  ops.push({
    id: "pits",
    action: "cut",
    shape: { kind: "point", at: [8, 0, 8] },
    repeat: { count: [8, 1, 8], stride: [6, 0, 6] },
  });
  for (let i = 0; i < 280; i++) {
    ops.push({
      id: "mark" + i,
      action: "paint",
      color: i % 3 ? "sand" : "snow",
      shape: { kind: "point", at: [12 + 2 * (i % 20), 12 + 2 * Math.floor(i / 20), 51] },
    });
  }
  return ops;
}

function fixture(): VoxelDocument {
  const ops: VoxelOperation[] = [];
  const rejected = workload === "reject128";
  if (workload === "slices128") {
    ops.push({
      id: "slabs",
      action: "add",
      color: "slate",
      shape: { kind: "box", min: origin, max: [128, 1, 128] },
      repeat: { count: [1, 64, 1], stride: [0, 2, 0] },
    });
  } else if (!rejected) {
    ops.push({
      id: "cube",
      action: "add",
      color: "slate",
      shape: { kind: "box", min: origin, max: extent, shell: workload.startsWith("shell") },
    });
  }
  if (rejected || workload.startsWith("paint")) {
    const half = size / 2;
    for (const x of [0, 1])
      for (const y of [0, 1]) {
        ops.push({
          id: "parity" + x + y,
          action: rejected ? "add" : "paint",
          color: "gold",
          shape: { kind: "point", at: [x, y, x ^ y] },
          repeat: { count: [half, half, half], stride: [2, 2, 2] },
        });
      }
  }
  if (workload === "fragments128") {
    for (let i = 0; i < 4095; i++)
      ops.push({
        id: "dot" + i,
        action: "paint",
        color: i % 3 ? "gold" : "ink",
        shape: { kind: "point", at: [2 * (i % 64), 2 * Math.floor(i / 64), 127] },
      });
  }
  const fit = workload === "fit64" || workload === "cancel64";
  return readVoxel({
    ...createVoxel(),
    size: extent,
    pivot: [size / 2, 0, size / 2],
    parts: {
      body: {
        ops:
          fit || ["stroke64", "stages64", "tools64", "live64"].includes(workload) ? lantern() : ops,
      },
    },
    delivery: fit
      ? { mode: "fit", maxTriangles: 500, clearances: [{ min: [24, 48, 28], max: [40, 60, 36] }] }
      : { mode: "exact" },
  });
}

const times: Record<string, number[]> = {};
let iteration = -warmups;
function record(name: string, start: number) {
  if (iteration >= 0) (times[name] ??= []).push(performance.now() - start);
}
function summarize(raw: number[]) {
  const sorted = [...raw].sort((a, b) => a - b);
  const n = raw.length;
  return {
    n,
    median: (sorted[Math.floor((n - 1) / 2)]! + sorted[Math.floor(n / 2)]!) / 2,
    p95: sorted[Math.ceil(0.95 * n) - 1],
    max: sorted.at(-1),
    raw,
  };
}

function edit(doc: VoxelDocument) {
  let grid = replayVoxel(evaluateVoxel(createVoxel()), doc);
  const regions = new Map<string, ReturnType<typeof meshVoxel>>();
  for (const region of grid.dirty) regions.set(region.min.join(), meshVoxel(grid, { region }));
  const rows = size === 32 ? 32 : 30;
  const z = size === 32 ? 31 : 51;
  for (; iteration < samples; iteration++) {
    const start = performance.now();
    const i = iteration + warmups;
    const y = (size === 32 ? 0 : 12) + (i % rows);
    const runs = voxelStroke(extent, [
      [14, y, z],
      [size === 32 ? 20 : 34, y, z],
    ]);
    const change = [
      { kind: "paint", color: "sky", select: { runs } },
      { kind: "cut", select: { runs } },
      { kind: "brush", action: "add", color: "sea", part: "body", shape: { kind: "runs", runs } },
    ][Math.floor(i / rows) % 3]!;
    const next = editVoxel(grid.doc, { changes: [change] });
    const replayStart = performance.now();
    const updated = replayVoxel(grid, next);
    record("incremental", replayStart);
    const meshStart = performance.now();
    for (const region of updated.dirty)
      regions.set(region.min.join(), meshVoxel(updated, { region }));
    record("dirtyMesh", meshStart);
    record("incrementalAndMesh", replayStart);
    const diff = voxelDiff(grid, updated, {});
    record("strokeToMesh", start);
    assert(diff.changedBounds);
    assert(updated.dirty.length);
    const coldStart = performance.now();
    const cold = evaluateVoxel(next);
    record("fullReplay", coldStart);
    const fullSurface = meshVoxel(cold);
    record("fullReplayAndMesh", coldStart);
    for (const field of ["cells", "owners", "writers"] as const)
      assert.deepEqual(updated[field], cold[field]);
    assert.equal(
      [...regions.values()].reduce((sum, m) => sum + m.faces, 0),
      fullSurface.faces,
    );
    grid = updated;
  }
  return { operations: grid.operations.length, triangles: meshVoxel(grid).triangles };
}

async function stages(input: string) {
  const { renderVoxelEvidence } = await import("../src/models/evidence");
  const source = new TextEncoder().encode(input);
  for (; iteration < samples; iteration++) {
    const start = performance.now();
    const parsed = voxelSource(model, source);
    record("parseValidate", start);
    const replay = performance.now();
    const grid = evaluateVoxel(parsed);
    record("replay", replay);
    const sweep = performance.now();
    const mesh = meshVoxel(grid);
    record("mesh", sweep);
    const encoding = performance.now();
    const { bytes } = await encodeVoxel(mesh);
    record("atlasEncodeAndReadback", encoding);
    const check = performance.now();
    await validateModelBytes(bytes);
    record("validatorOnly", check);
    const projection = performance.now();
    const { png } = await renderVoxelEvidence(grid, {
      views: ["front", "side", "top", "iso"],
      width: 128,
      height: 128,
      images: "sheet",
    });
    record("projectionAndPng", projection);
    assert(png?.length);
  }
}

async function tools(input: string) {
  const { Effect } = await import("effect");
  const { AssetsServiceKey, buildTools, loadAuthoring } = await import("@takten/build");
  const { serveSession } = await import("@takten/session");
  const { createHostEffect } = await import("@takten/tools-host");
  const { modelTools, runModelTool } = await import("../src/models/tools");
  const file = "assets/" + model;
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtemp(join(tmpdir(), "voxel-bench-"))),
          (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
        );
        yield* Effect.promise(async () => {
          await Bun.write(
            join(root, "takten.json"),
            JSON.stringify({ name: "bench", plugins: [{ use: "@takten/media/models" }] }),
          );
          await Bun.write(join(root, "src/main.ts"), "export const inputs = [];");
          await Bun.write(join(root, "scenes/main.scene"), '{"entities":{}}');
          await Bun.write(
            join(root, "src/authoring.ts"),
            'import { ComponentRegistry } from "@takten/scene"; export const registry = new ComponentRegistry({ names: { layer: ["world"] } });',
          );
          await Bun.write(join(root, file), input);
        });
        const host = yield* createHostEffect();
        yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        const project = yield* host.project.open(root);
        const assets = yield* host.service(AssetsServiceKey);
        const convert = () =>
          Effect.promise(() =>
            assets.convert(model, Bun.file(join(root, file)), { project, target: "web" }),
          );
        const first = performance.now();
        const imported = yield* convert();
        const firstImportMs = performance.now() - first;
        assert(imported.file.siblings?.length);
        if (workload === "live64") {
          const authoring = yield* Effect.promise(() => loadAuthoring(project));
          yield* Effect.acquireRelease(serveSession(host, { authoring, port: 0 }), (live) =>
            Effect.orDie(live.stop()),
          );
        }
        const [inspect, preview, save] = modelTools;
        const initial = performance.now();
        const { result } = yield* runModelTool(host, inspect, { file, topic: "summary" });
        const firstInspectMs = performance.now() - initial;
        assert.equal(result.source, workload === "live64" ? "session" : "disk");
        const expectedRevision = result.revision;
        for (; iteration < samples; iteration++) {
          const cached = performance.now();
          const hit = yield* convert();
          record("cachedImport", cached);
          assert.deepEqual(hit.file.siblings, imported.file.siblings);
          const summary = performance.now();
          yield* runModelTool(host, inspect, { file, topic: "summary" });
          record("inspect", summary);
          const plain = performance.now();
          const reviewed = yield* runModelTool(host, preview, { file, images: "none" });
          record("preview", plain);
          const image = performance.now();
          const sheet = yield* runModelTool(host, preview, {
            file,
            images: "sheet",
            width: 128,
            height: 128,
            views: ["front", "side", "top", "iso"],
          });
          record("sheet", image);
          assert(sheet.png?.length);
          const output = performance.now();
          const saved = yield* runModelTool(host, save, {
            file,
            format: "glb",
            name: "lamp" + (iteration + warmups),
            expectedRevision,
            expectedCandidateHash: reviewed.result.candidateHash,
          });
          record("export", output);
          assert(saved.result.bytes);
        }
        const glb = yield* Effect.promise(() =>
          deliverModel(model, new TextEncoder().encode(input)),
        );
        const control = yield* Effect.promise(() =>
          assets.convert("bench.glb", new Blob([glb.bytes.slice()]), { project, target: "web" }),
        );
        assert.deepEqual(
          control.file.siblings?.map((s) => s.bytes),
          imported.file.siblings.map((s) => s.bytes),
        );
        return {
          firstImportMs,
          firstInspectMs,
          descriptorBytes: imported.file.content.size,
          glbDescriptorBytes: control.file.content.size,
          resources: imported.file.siblings.map((s) => s.bytes.length),
        };
      }),
    ),
  );
}

async function delivery(doc: VoxelDocument) {
  let result;
  let coldMs = 0;
  let coldPeakKiB = 0;
  let cancelled = 0;
  let completedBeforeAbort = 0;
  for (; iteration < samples; iteration++) {
    const color = "#" + (0x56647a + iteration + warmups).toString(16);
    const source = new TextEncoder().encode(
      voxelKind.serialize({ ...doc, palette: { ...doc.palette, slate: color } }),
    );
    const start = performance.now();
    if (workload === "reject128") {
      await assert.rejects(deliverModel(model, source), (error: unknown) => {
        assert(error instanceof VoxelLimitError);
        assert.equal(error.phase, "surface rectangles");
        result = { limit: error.limit, actual: error.actual, phase: error.phase };
        return true;
      });
      record("reject", start);
    } else if (workload === "cancel64") {
      // Include event-loop delay. Timing only from abort() would hide synchronous work.
      const controller = new AbortController();
      const due = start + 125;
      let stop = 0;
      const timer = setTimeout(() => {
        stop = performance.now();
        record("abortDispatchDelay", due);
        controller.abort();
      }, 125);
      try {
        const pending = deliverModel(model, source, undefined, controller.signal);
        record("firstYield", start);
        await pending;
        assert(!controller.signal.aborted);
        if (iteration >= 0) completedBeforeAbort++;
      } catch (error) {
        if (!controller.signal.aborted || !(error instanceof Error) || error.name !== "AbortError")
          throw error;
        record("abortToReject", stop);
        if (iteration >= 0) cancelled++;
      } finally {
        clearTimeout(timer);
        record("dueToSettlement", due);
      }
    } else {
      const signal = workload === "fit64" ? new AbortController().signal : undefined;
      const built = await deliverModel(model, source, undefined, signal);
      record("delivery", start);
      assert("cost" in built);
      const { cost, bytes } = built;
      assert.equal(cost.glbBytes, bytes.length);
      if (workload === "fit64") assert(cost.exactTriangles > 500 && cost.triangles <= 500);
      else if (workload === "slices128") assert.equal(cost.triangles, 64 * 12);
      else assert.equal(cost.triangles, workload.startsWith("shell") ? 24 : 12);
      if (iteration === -warmups)
        result = {
          sourceBytes: source.length,
          cost,
          glbHash: sha256Hex(bytes),
          attempts: built.attempts.length,
        };
    }
    if (iteration === -warmups) {
      coldMs = performance.now() - start;
      coldPeakKiB = process.resourceUsage().maxRSS;
    }
  }
  return { coldMs, coldPeakKiB, cancelled, completedBeforeAbort, ...result };
}

const doc = fixture();
const input = voxelKind.serialize(doc);
const baseKiB = process.memoryUsage().rss / 1024;
let details;
if (strokes) details = edit(doc);
else if (workload === "stages64") await stages(input);
else if (workload === "tools64" || workload === "live64") details = await tools(input);
else details = await delivery(doc);
const peakKiB = process.resourceUsage().maxRSS;
console.log(
  JSON.stringify({
    workload,
    os: release(),
    cpu: cpus()[0]!.model,
    memory: totalmem(),
    bun: Bun.version,
    warmups,
    sourceHash: sha256Hex(input),
    baseKiB,
    peakKiB,
    details,
    ms: Object.fromEntries(Object.entries(times).map(([name, raw]) => [name, summarize(raw)])),
  }),
);
