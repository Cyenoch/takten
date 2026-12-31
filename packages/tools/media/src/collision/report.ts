import {
  CommandError,
  commandsFingerprint,
  editingRegistry,
  parseData,
  type DataSet,
} from "@takten/commands";
import type { LoadedAuthoring } from "@takten/build";
import { collisionKind, collisionLimits, type CollisionRecipe } from "@takten/build/collision";
import {
  DEFAULT_MAX_QUEUED_WS_BYTES,
  RegularFileReadError,
  type Project,
  sha256Hex,
} from "@takten/tools-host";
import type { ProjectSnapshot } from "@takten/session";
import type { SessionClient } from "@takten/session/client";
import type { VoxelDocument } from "@takten/voxel";
import { voxelKind } from "@takten/voxel/authoring";
import { compareKeys, parseDocument } from "@takten/scene";
import { projectBytes, voxelBytes } from "../models/tools/input";
import { page, conflict, checkSize, type Row } from "../models/tools/report";
import type { CollisionInput, ModelRequest } from "../models/tools/requests";
import { bake } from "./bake";
import { placementUses, planPlacements, type BakedRecipe } from "./placement";

type Request = Extract<ModelRequest, { name: `collision.${string}` }>;
type Review = BakedRecipe & { sourceDigest: string; recipeDigest: string };

function selectedContent(
  client: SessionClient,
  snapshot: ProjectSnapshot,
  authoring: LoadedAuthoring,
) {
  const documents = new Map(client.state.documents);
  const data = new Map(client.state.data);
  for (const file of snapshot.deleted) {
    documents.delete(file);
    data.delete(file);
  }
  // The snapshot includes managed source drafts newer than the visual documents.
  for (const [file, text] of Object.entries(snapshot.files)) {
    if (/\.(scene|prefab)$/.test(file))
      documents.set(file, parseDocument(text, file, authoring.registry));
    else if (file.endsWith(collisionKind.suffix))
      data.set(file, parseData(collisionKind, text, file));
  }
  const registry = editingRegistry(authoring.registry, data, authoring.dataKinds);
  return { documents, data, registry };
}

async function bakeSelection(
  project: Project,
  snapshot: ProjectSnapshot,
  request: Request,
  data: DataSet,
  signal: AbortSignal,
) {
  const { file, destination, remap, recipes, pivot } = request.args;
  const selected: readonly CollisionInput[] = recipes
    ? recipes.toSorted((a, b) => compareKeys(a.file, b.file))
    : [{ file: file!, destination, remap }];
  const { revision } = snapshot;
  const stale =
    request.name === "collision.accept" && request.args.expectedRevision !== revision
      ? request.args.expectedCandidateHash.split(".", selected.length + 1).slice(1)
      : undefined;
  const pending = selected.map((input) => {
    const { file } = input;
    const original = data.get(file) as CollisionRecipe | undefined;
    if (!original) {
      if (stale) conflict("Missing collision recipe " + file, revision);
      throw new Error("Missing collision recipe " + file);
    }
    if (recipes && original.kind === "mask")
      throw new Error(file + ": review a planar mask separately with file and pivot");
    if (pivot && original.kind !== "mask") throw new Error("Pivot requires a planar mask");
    const recipe = original.kind === "mask" && pivot ? { ...original, pivot } : original;
    return { ...input, recipe };
  });
  const lastUser = new Map(pending.map(({ file, recipe }) => [recipe.source, file]));
  const shared = new Map<string, { bytes: Uint8Array; digest: string }>();
  const disk = new Map<string, { size: number; digest: string }>();
  const changed: string[] = [];
  const reviews: Review[] = [];
  const totals = { parts: 0, vertices: 0, triangles: 0, bytes: 0 };
  for (const [index, item] of pending.entries()) {
    signal.throwIfAborted();
    const { file, recipe } = item;
    const path = recipe.source;
    let asset = shared.get(path);
    if (!asset) {
      if (snapshot.deleted.includes(path)) conflict(file + ": deleted input " + path, revision);
      let voxel;
      if (path.endsWith(voxelKind.suffix)) {
        const text = snapshot.files[path];
        voxel = text === undefined ? data.get(path) : parseData(voxelKind, text, path);
      }
      try {
        const bytes = voxel
          ? voxelBytes(voxel as VoxelDocument)
          : projectBytes(
              project.root,
              path,
              recipe.limits?.sourceBytes ?? collisionLimits.sourceBytes,
            );
        asset = { bytes, digest: sha256Hex(bytes) };
        if (!voxel) disk.set(path, { size: bytes.byteLength, digest: asset.digest });
      } catch (error) {
        if (!(error instanceof RegularFileReadError)) throw error;
        const message = file + ": " + error.message;
        if (stale) conflict(message, revision);
        throw new Error(message, { cause: error });
      }
    }
    // Keep bytes only while another selected recipe still needs the same proxy.
    if (lastUser.get(path) === file) shared.delete(path);
    else shared.set(path, asset);
    if (stale) {
      if (asset.digest !== stale[index]) changed.push(file + " (" + path + ")");
      continue;
    }
    const result = await bake(file, recipe, asset.bytes, signal);
    for (const key of ["parts", "vertices", "triangles", "bytes"] as const)
      totals[key] += result.totals[key];
    if (recipes && !item.destination && !recipe.placement)
      result.issues.push(file + ": choose a destination file and body");
    reviews.push({
      ...item,
      result,
      sourceDigest: asset.digest,
      recipeDigest: sha256Hex(collisionKind.serialize(recipe)),
    });
  }
  if (stale) {
    const locations = changed.length ? changed : pending.map((item) => item.file);
    conflict("Project revision changed. Review " + locations.join(", "), revision);
  }
  return { reviews, totals, disk };
}

function geometryRows(reviews: Review[], part: string | undefined, multiple: boolean) {
  return (start: number, limit: number) => {
    const items: Row[] = [];
    const size = 768;
    let total = 0;
    function emit(file: string, id: string, vertices: number[], indices: number[]) {
      const count = Math.ceil(Math.max(vertices.length, indices.length) / size);
      for (let i = Math.max(0, start - total); i < count && items.length < limit; i++) {
        const offset = i * size;
        items.push({
          ...(multiple && { file }),
          id,
          offset,
          vertices: vertices.slice(offset, offset + size),
          indices: indices.slice(offset, offset + size),
        });
      }
      total += count;
    }
    for (const { file, result } of reviews) {
      if (!part || part === "source") {
        if (result.mesh) emit(file, "source", result.mesh.vertices, result.mesh.indices);
        result.mask?.loops.forEach((vertices, i) => emit(file, "loop-" + i, vertices, []));
      }
      for (const item of result.parts)
        if (!part || part === item.name) emit(file, item.name, item.vertices, item.indices);
    }
    if (!total) throw new Error("Unknown collision part " + part);
    return { items, total };
  };
}

function detail(item: Review, plan: ReturnType<typeof planPlacements> | undefined) {
  const { result, file, recipe } = item;
  const placement = plan?.placements.get(file) ?? recipe.placement;
  const children = new Map(placement?.children.map((child) => [child.key, child.id]));
  return {
    parts: result.parts.map((part) => ({ ...part, child: children.get(part.key) })),
    items: result.costs,
    mesh: result.mesh,
    loops: result.mask?.loops,
  };
}

export async function collisionReport(
  project: Project,
  client: SessionClient,
  snapshot: ProjectSnapshot,
  request: Request,
  authoring: LoadedAuthoring,
  signal: AbortSignal,
  editor: boolean,
) {
  const { source, revision } = snapshot;
  const { recipes, pivot } = request.args;
  if (!authoring.dataKinds.some((kind) => kind.suffix === collisionKind.suffix))
    throw new Error("Register @takten/media/collision in takten.json");
  const { documents, data, registry } = selectedContent(client, snapshot, authoring);
  const { reviews, totals, disk } = await bakeSelection(project, snapshot, request, data, signal);
  let plan: ReturnType<typeof planPlacements> | undefined;
  if (!reviews.some(({ result }) => result.issues.length)) {
    try {
      plan = planPlacements(reviews, documents, registry, data);
    } catch (error) {
      if (!(error instanceof CommandError) || error.code !== "CONFLICT") throw error;
      if (!recipes && !editor && request.name === "collision.preview") throw error;
      for (const review of reviews) {
        const issue = error.issues.find((issue) => issue.file === review.file);
        if (issue) review.result.issues.push(editor ? issue.message : error.message);
      }
    }
  }
  const issues = [...new Set(reviews.flatMap(({ result }) => result.issues))];
  const commands = plan?.commands ?? [];
  const first = reviews[0]!;
  if (plan && pivot) {
    const original = data.get(first.file) as CollisionRecipe;
    if (original.kind === "mask" && pivot.some((v, i) => v !== original.pivot[i]))
      commands.unshift({
        name: "data.set",
        input: { file: first.file, path: ["pivot"], value: pivot },
      });
  }
  const batch = {
    label:
      reviews.length > 1
        ? "Accept " + reviews.length + " collision recipes"
        : "Accept " + first.recipe.name,
    commands,
    expectedRevision: revision,
  };
  signal.throwIfAborted();
  for (const [path, asset] of disk) {
    try {
      const bytes = projectBytes(project.root, path, asset.size);
      if (sha256Hex(bytes) !== asset.digest)
        conflict(path + " changed during collision review.", revision);
    } catch (error) {
      if (!(error instanceof RegularFileReadError)) throw error;
      conflict(error.message, revision);
    }
  }
  const preview = { type: "preview", ...batch } as const;
  if (commands.length && source === "session") {
    const bytes = Buffer.byteLength(
      JSON.stringify({ id: Number.MAX_SAFE_INTEGER, request: preview }),
    );
    if (bytes > DEFAULT_MAX_QUEUED_WS_BYTES)
      throw new Error(
        `[LIMIT] Collision preview needs ${bytes} bytes. Session limit: ${DEFAULT_MAX_QUEUED_WS_BYTES}.`,
      );
  }
  // The conditional dry run checks the entire revision, including the disk inputs.
  const confirmed = commands.length
    ? await client.request(preview)
    : await client.request({ type: "snapshot", expectedRevision: revision });
  if (confirmed.source !== source || confirmed.revision !== revision)
    conflict("Collision input changed.", confirmed.revision);
  signal.throwIfAborted();
  const operation = "operation" in confirmed ? confirmed.operation : undefined;
  const reviewed = reviews.map(
    ({ file, destination, remap, recipeDigest, sourceDigest, result }) => [
      file,
      destination,
      remap,
      recipeDigest,
      sourceDigest,
      result.fingerprint,
    ],
  );
  const hash = sha256Hex(
    commandsFingerprint([
      {
        name: "collision",
        input: [source, revision, operation, reviewed],
      },
    ]),
  );
  // A second process can identify a stale proxy without storing the preview on disk.
  const candidateHash =
    reviews.length > 1 ? [hash, ...reviews.map((item) => item.sourceDigest)].join(".") : hash;
  const identity = {
    source,
    revision,
    candidateHash,
    ...(!recipes && {
      file: first.file,
      sourceDigest: first.sourceDigest,
      recipeDigest: first.recipeDigest,
      fingerprint: first.result.fingerprint,
    }),
  };
  if (request.name === "collision.accept") {
    if (request.args.expectedCandidateHash !== candidateHash)
      conflict(
        "Collision plan changed. Review " + reviews.map((item) => item.file).join(", "),
        revision,
      );
    if (!plan || (!recipes && !first.destination && !first.recipe.placement))
      throw new Error(issues.join("\n") || "Choose a placement before acceptance");
    // The editor submits on its own connection so Undo belongs to the reviewing user.
    if (editor) return { result: { ...identity, batch } };
    if (!commands.length) return { result: { ...identity, changed: [] } };
    const receipt = await client.request({ type: "edit", ...batch });
    return { result: { ...identity, ...receipt } };
  }
  const affected = plan?.affected ?? placementUses(reviews, documents, registry);
  const summaries = reviews.map(
    ({ file, recipe, destination, result, sourceDigest, recipeDigest }) => {
      const target = destination ?? recipe.placement;
      return {
        file,
        sourceDigest,
        recipeDigest,
        fingerprint: result.fingerprint,
        asset: recipe.source,
        kind: recipe.kind,
        totals: result.totals,
        limits: result.limits,
        issues: result.issues,
        uses: affected.get(file)!.length,
        matched: result.sources.length,
        ...(target && { destination: { file: target.file, body: target.body } }),
        ...(recipe.kind === "mask" && {
          area: result.mask?.area,
          holes: result.mask?.holes,
          threshold: recipe.threshold,
          pivot: recipe.pivot,
        }),
      };
    },
  );
  const summary = {
    ...identity,
    changes: commands.length,
    ...(recipes
      ? {
          totals,
          issues,
          recipes: summaries,
          uses: summaries.reduce((n, item) => n + item.uses, 0),
        }
      : summaries[0]!),
  };
  const { args } = request;
  const focused = args.focus ? reviews.filter((item) => item.file === args.focus) : reviews;
  if (!focused.length) throw new Error("Recipe outside this selection: " + args.focus);
  if (editor && request.name === "collision.preview" && args.topic === "geometry") {
    if (!recipes) return { result: { ...summary, ...detail(first, plan) } };
    // Switching the highlighted recipe only changes the local overlay.
    return {
      result: {
        ...summary,
        recipes: summaries.map((item, i) => ({ ...item, ...detail(reviews[i]!, plan) })),
      },
    };
  }
  const { topic, part, focus, limit, cursor } = args;
  const rows =
    topic === "geometry"
      ? geometryRows(focused, part, !!recipes)
      : focused.flatMap(({ file, result }) => {
          const prefix = recipes ? { file } : {};
          if (topic === "sources") return result.sources.map((id) => ({ ...prefix, id }));
          if (topic === "uses") return affected.get(file)!.map((id) => ({ ...prefix, id }));
          return result.costs
            .filter((item) => !part || part === item.name)
            .map((item) => ({ ...prefix, id: item.name, ...item }));
        });
  const query = { topic, part, focus, limit, cursor, candidateHash };
  const report = page(snapshot, query, rows, summary);
  checkSize(report);
  return { result: report };
}
