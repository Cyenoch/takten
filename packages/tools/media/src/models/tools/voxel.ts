import { dataEqual } from "@takten/commands";
import { sha256Hex } from "@takten/tools-host";
import {
  evaluateVoxel,
  readVoxelPalette,
  readVoxelProfile,
  voxelDiff,
  voxelFaces,
  type VoxelGuards,
  type VoxelGrid,
  voxelPalette,
  voxelUsage,
  type VoxelDocument,
  type VoxelProfile,
} from "@takten/voxel";
import { palettePng, readPalettePng, renderVoxelEvidence } from "../evidence";
import { inspectMotion } from "../motion";
import { VoxelBudgetError } from "../voxel";
import { budgetDiagnostic, deliver, publish } from "./delivery";
import { projectBytes, type Selection, type ModelInput } from "./input";
import { modelError, page, type Report } from "./report";
import type { Args, ModelRequest } from "./requests";
import { inspectGrid, voxelSummary } from "./spatial";

async function analyzePalette(
  selection: Selection,
  doc: VoxelDocument,
  args: Args<"voxel.preview">,
): Promise<Report> {
  const { file, maxColors, background, mapping } = args.palette!;
  if (!args.file || args.command || args.document)
    throw new Error("[INVALID_INPUT] Palette analysis requires a project file.");
  const bytes = projectBytes(selection.root, file, 4 * 1024 * 1024);
  const digest = sha256Hex(bytes);
  const { palette, png, ...metrics } = file.endsWith(".json")
    ? {
        palette: readVoxelPalette(JSON.parse(new TextDecoder().decode(bytes)), file),
        png: undefined,
      }
    : await readPalettePng(bytes, {
        ...(maxColors && { maxColors }),
        ...(background && { background }),
        preview: !!args.images && args.images !== "none",
      });
  const ids = Object.keys(palette.palette);
  const collisions = ids.filter((id) => Object.hasOwn(doc.palette, id));
  const capacity = 255 - Object.keys(doc.palette).length;
  const usages = voxelUsage(evaluateVoxel(doc));
  const command = {
    name: "voxel.edit",
    input: {
      file: args.file,
      expectedDependencies: { [file]: digest },
      changes: [{ kind: "palette", value: palette, ...(mapping && { mapping }) }],
    },
  };
  const affected = usages.filter(
    ({ id }) => mapping && (id !== mapping[id] || !dataEqual(doc.palette[id], palette.palette[id])),
  );
  const status = !mapping && (collisions.length || ids.length > capacity) ? "conflict" : "proposed";
  if (status === "proposed") await selection.preview([command]);
  return {
    result: {
      status,
      command,
      palette: {
        file,
        digest,
        capacity,
        collisions,
        locked: doc.lockedSwatches ?? [],
        affectedOperations: affected.reduce((n, row) => n + row.operations, 0),
        ...metrics,
      },
    },
    ...(png && { png }),
  };
}

function withProfile(input: ModelInput, profile?: VoxelProfile) {
  if (!profile) return input;
  const voxel = input.voxel!;
  return { ...input, voxel: { ...voxel, delivery: readVoxelProfile(profile, voxel, input.model) } };
}

async function product(input: ModelInput, signal: AbortSignal) {
  const output = await deliver(input, signal);
  if (!("grid" in output)) throw new Error("[INVALID_INPUT] Expected voxel model.");
  return output;
}

type Delivery = Awaited<ReturnType<typeof product>>;
type Cost = Pick<Delivery["cost"], "triangles" | "geometryBytes" | "textureBytes">;

async function exactCost(input: ModelInput, signal: AbortSignal) {
  try {
    const { cost } = await product(withProfile(input, { mode: "exact" }), signal);
    return { cost };
  } catch (error) {
    signal.throwIfAborted();
    return { problem: modelError(error).problems[0] };
  }
}

async function comparisonCost(input: ModelInput, signal: AbortSignal, profile?: VoxelProfile) {
  try {
    const { cost } = await product(withProfile(input, profile), signal);
    return { cost };
  } catch (error) {
    signal.throwIfAborted();
    // Budgets below the proven minimum fail before meshing. Measure only for the report.
    if (error instanceof VoxelBudgetError)
      return error.report.baseline ? { cost: error.report.baseline } : exactCost(input, signal);
    return { problem: modelError(error).problems[0] };
  }
}

async function comparison(
  selection: Selection,
  args: Args<"voxel.preview">,
  grid: VoxelGrid,
  base: VoxelGrid | undefined,
  cost?: Cost,
) {
  if (!base || !selection.before) return {};
  const diff = editDiff(base, grid, args);
  const previous = await comparisonCost(selection.before, selection.signal, args.profile);
  if (!previous.cost) return { editDiff: diff, previousCostUnavailable: previous.problem };
  const previousCost = previous.cost;
  return {
    editDiff: diff,
    previousCost,
    ...(cost && {
      costDelta: {
        triangles: cost.triangles - previousCost.triangles,
        geometryBytes: cost.geometryBytes - previousCost.geometryBytes,
        textureBytes: cost.textureBytes - previousCost.textureBytes,
      },
    }),
  };
}

function editDiff(base: VoxelGrid, grid: VoxelGrid, args: Args<"voxel.preview">) {
  // The session already checked the command against its active schema.
  const guards = args.command?.input.guards as VoxelGuards | undefined;
  const pairs = (source: VoxelGrid) =>
    new Map(voxelFaces(source).contacts.map(({ a, b, faces }) => [a + "/" + b, faces]));
  const before = pairs(base),
    after = pairs(grid);
  const contacts = [...new Set([...before.keys(), ...after.keys()])].flatMap((id) => {
    const from = before.get(id) ?? 0,
      to = after.get(id) ?? 0;
    return from === to ? [] : [{ id, from, to, delta: to - from }];
  });
  return {
    ...voxelDiff(base, grid, { preserveSilhouette: ["front", "side", "top"], ...guards }),
    addedParts: grid.doc.order.filter((id) => !Object.hasOwn(base.doc.parts, id)),
    removedParts: base.doc.order.filter((id) => !Object.hasOwn(grid.doc.parts, id)),
    contacts: contacts.slice(0, 16),
    changedContacts: contacts.length,
  };
}

function measurements(delivery: Delivery, variant: boolean) {
  const { candidateHash, quality, selected, profile } = delivery;
  return {
    status: "ready",
    candidateHash,
    cost: {
      ...delivery.cost,
      ...(profile.maxTriangles && { maxTriangles: profile.maxTriangles }),
    },
    profile,
    variant,
    selected,
    deliveryDiff: { ...quality, changedSurfaceColors: delivery.cost.changedSurfaceColors },
    runtime: { measured: false, inspect: "audit_render with rendered: true" },
  };
}

async function preview(selection: Selection, args: Args<"voxel.preview">): Promise<Report> {
  const { input, before, signal } = selection;
  const doc = input.voxel!;
  const { reference, images = "none", ...options } = args;
  const base = before?.voxel && evaluateVoxel(before.voxel);
  const candidate = withProfile(input, args.profile);
  let delivery: Delivery | undefined;
  let failure;
  try {
    delivery = await product(candidate, signal);
  } catch (error) {
    signal.throwIfAborted();
    failure = error;
  }
  const grid = delivery?.selected.threshold === "exact" ? delivery.grid : evaluateVoxel(doc);
  const budget = failure instanceof VoxelBudgetError ? failure : undefined;
  const exact = budget && !budget.report.baseline ? await exactCost(input, signal) : undefined;
  const cost = delivery?.cost ?? budget?.report.cheapest ?? budget?.report.baseline ?? exact?.cost;
  const difference = await comparison(selection, args, grid, base, cost);
  let problem;
  if (!delivery) {
    problem = budget
      ? budgetDiagnostic(budget, {
          cost,
          ...(exact && { baseline: exact.cost, costUnavailable: exact.problem }),
          ...difference,
        })
      : modelError(failure);
    if ((args.stage !== "source" && args.stage !== "base") || args.pick?.stage === "delivery")
      throw problem;
  }
  const ref = reference && {
    ...reference,
    png: projectBytes(selection.root, reference.file, 4 * 1024 * 1024),
  };
  const { png, ...evidence } = await renderVoxelEvidence(grid, {
    ...options,
    images,
    ...(delivery && {
      delivery: delivery.grid,
      ...(delivery.sample && { sample: delivery.sample }),
    }),
    ...(base && { base }),
    ...(ref && { reference: ref }),
  });
  return {
    result: {
      ...(delivery
        ? measurements(delivery, args.profile !== undefined)
        : {
            status: "source-only",
            candidateHash: input.modelDigest,
            deliveryFailure: problem?.problems[0],
          }),
      ...voxelSummary(input, grid),
      ...evidence,
      ...(ref && { referenceDigest: sha256Hex(ref.png) }),
      ...difference,
    },
    ...(png && { png }),
  };
}

async function exportPalette(selection: Selection, args: Args<"voxel.export">): Promise<Report> {
  const { input, signal } = selection;
  const { format, expectedCandidateHash } = args;
  const palette = voxelPalette(input.voxel!);
  const png = format === "palette-png";
  const bytes = png
    ? await palettePng(palette)
    : new TextEncoder().encode(JSON.stringify(palette) + "\n");
  // A palette can be reviewed directly from source or as part of a delivered model.
  const measured =
    expectedCandidateHash && expectedCandidateHash !== input.modelDigest
      ? measurements(
          await product(withProfile(input, args.profile), signal),
          args.profile !== undefined,
        )
      : {
          candidateHash: input.modelDigest,
          stage: "source",
          swatches: Object.keys(palette.palette).length,
        };
  const receipt = await publish(selection, args, measured, bytes, png ? "png" : "json");
  return { result: { ...measured, ...receipt, format } };
}

type VoxelRequest = Extract<ModelRequest, { name: `voxel.${string}` }>;
export async function voxelReport(selection: Selection, request: VoxelRequest): Promise<Report> {
  const { input, signal } = selection;
  const doc = input.voxel!;
  if (request.name === "voxel.inspect" && request.args.topic !== "cost")
    return { result: inspectGrid(selection, request.args) };
  if (request.name === "voxel.preview")
    return request.args.palette
      ? analyzePalette(selection, doc, request.args)
      : preview(selection, request.args);
  if (request.name === "voxel.export" && request.args.format.startsWith("palette-"))
    return exportPalette(selection, request.args);
  const profile = "profile" in request.args ? request.args.profile : undefined;
  const delivery = await product(withProfile(input, profile), signal).catch((error) => {
    if (error instanceof VoxelBudgetError) throw budgetDiagnostic(error);
    throw error;
  });
  const measured = measurements(delivery, profile !== undefined);
  if (request.name === "voxel.inspect") {
    const { ids } = request.args;
    const rows = delivery.owners
      .filter(({ part }) => !ids || ids.includes(part))
      .map((row) => ({ ...row, id: row.part }));
    return { result: page(selection, request.args, rows, measured) };
  }
  const { format, view = "iso", ...options } = request.args;
  let bytes = delivery.bytes;
  if (format === "png") {
    const grid = delivery.selected.threshold === "exact" ? delivery.grid : evaluateVoxel(doc);
    const evidence = await renderVoxelEvidence(grid, {
      ...options,
      views: [view],
      images: "sheet",
      stage: "delivery",
      delivery: delivery.grid,
      ...(delivery.sample && { sample: delivery.sample }),
    });
    bytes = evidence.png!;
  } else await inspectMotion(bytes, input.model);
  const receipt = await publish(
    selection,
    request.args,
    measured,
    bytes,
    format === "png" ? "png" : "glb",
  );
  return { result: { ...measured, ...receipt, format, ...(format === "png" && { view }) } };
}
