import { editingRegistry } from "@takten/commands";
import type { LoadedAuthoring } from "@takten/build";
import { collisionKind, collisionLimits, type CollisionRecipe } from "@takten/build/collision";
import { type Project, sha256Hex } from "@takten/tools-host";
import type { ProjectSnapshot } from "@takten/session";
import type { SessionClient } from "@takten/session/client";
import { voxelKind } from "@takten/voxel/authoring";
import type { SourceDocument } from "@takten/scene";
import { projectBytes } from "../models/tools/input";
import { page, conflict, checkSize, type Row } from "../models/tools/report";
import type { ModelRequest } from "../models/tools/requests";
import { bake, type Bake } from "./bake";
import { existingUses, planPlacement } from "./placement";

type Request = Extract<ModelRequest, { name: `collision.${string}` }>;

function geometryRows(result: Bake, part?: string) {
  const rows: Row[] = [];
  function emit(id: string, vertices: number[], indices: number[]) {
    for (let i = 0; i < Math.max(vertices.length, indices.length); i += 768)
      rows.push({
        id,
        offset: i,
        vertices: vertices.slice(i, i + 768),
        indices: indices.slice(i, i + 768),
      });
  }
  if (!part || part === "source") {
    if (result.mesh) emit("source", result.mesh.vertices, result.mesh.indices);
    result.mask?.loops.forEach((vertices, i) => emit("loop-" + i, vertices, []));
  }
  for (const item of result.parts)
    if (!part || part === item.name) emit(item.name, item.vertices, item.indices);
  if (!rows.length) throw new Error("Unknown collision part " + part);
  return rows;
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
  const { file, destination, remap } = request.args;
  const read = async (path: string) => {
    const value = await client.request({ type: "read", file: path, expectedRevision: revision });
    if (value.format !== "json") throw new Error("Expected an editable JSON document at " + path);
    return value.content;
  };
  if (!authoring.dataKinds.some((kind) => kind.suffix === collisionKind.suffix))
    throw new Error("Register @takten/media/collision in takten.json");
  const original = collisionKind.normalize(await read(file), file) as CollisionRecipe;
  const { pivot } = request.args;
  if (pivot && original.kind !== "mask") throw new Error("Pivot requires a planar mask");
  const recipe = original.kind === "mask" && pivot ? { ...original, pivot } : original;
  const documents = new Map(client.state.documents);
  const data = new Map(client.state.data);
  for (const path of snapshot.deleted) {
    documents.delete(path);
    data.delete(path);
  }
  for (const path of Object.keys(snapshot.files)) {
    if (/\.(scene|prefab)$/.test(path)) documents.set(path, (await read(path)) as SourceDocument);
    if (path.endsWith(collisionKind.suffix))
      data.set(path, path === file ? recipe : collisionKind.normalize(await read(path), path));
  }
  const registry = editingRegistry(authoring.registry, data, authoring.dataKinds);
  const managed =
    recipe.source.endsWith(".voxel") &&
    (client.state.data.has(recipe.source) || Object.hasOwn(snapshot.files, recipe.source));
  const disk = () =>
    projectBytes(
      project.root,
      recipe.source,
      recipe.limits?.sourceBytes ?? collisionLimits.sourceBytes,
    );
  const bytes = managed
    ? new TextEncoder().encode(voxelKind.serialize(await read(recipe.source)))
    : disk();
  const sourceDigest = sha256Hex(bytes);
  const recipeDigest = sha256Hex(collisionKind.serialize(recipe));
  const result = await bake(file, recipe, bytes, signal);
  let plan: ReturnType<typeof planPlacement> | undefined;
  if (!result.issues.length && (destination || recipe.placement)) {
    try {
      plan = planPlacement(file, recipe, result, documents, registry, destination, remap);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        (request.name !== "collision.inspect" && !(editor && request.name === "collision.preview"))
      )
        throw error;
      result.issues.push(error.message);
    }
  }
  const affected =
    plan?.affected ??
    (recipe.kind === "mask" ? [] : existingUses(result, documents, registry, recipe));
  const candidateHash = sha256Hex(
    JSON.stringify([
      source,
      revision,
      sourceDigest,
      recipeDigest,
      result.fingerprint,
      plan?.placement,
    ]),
  );
  const batch = {
    label: "Accept " + recipe.name,
    commands: plan?.commands ?? [],
    expectedRevision: revision,
  };
  if (pivot && original.kind === "mask" && pivot.some((v, i) => v !== original.pivot[i]))
    batch.commands.unshift({ name: "data.set", input: { file, path: ["pivot"], value: pivot } });
  if (batch.commands.length) await client.request({ type: "preview", ...batch });
  signal.throwIfAborted();
  const current = await client.request({ type: "snapshot", expectedRevision: revision });
  if (
    current.diskRevision !== snapshot.diskRevision ||
    (!managed && sha256Hex(disk()) !== sourceDigest)
  )
    conflict("Collision input changed.", current.revision);
  signal.throwIfAborted();
  const identity = {
    source,
    revision,
    file,
    sourceDigest,
    recipeDigest,
    candidateHash,
    fingerprint: result.fingerprint,
  };
  if (request.name === "collision.accept") {
    if (request.args.expectedCandidateHash !== candidateHash)
      conflict("Collision plan changed.", revision);
    if (!plan) throw new Error(result.issues.join("\n") || "Choose a placement before acceptance");
    // The editor submits on its own connection so Undo belongs to the reviewing user.
    if (editor) return { result: { ...identity, batch } };
    if (!batch.commands.length) return { result: { ...identity, changed: [] } };
    const receipt = await client.request({ type: "edit", ...batch });
    return { result: { ...identity, ...receipt } };
  }
  const { args } = request;
  const summary = {
    ...identity,
    asset: recipe.source,
    kind: recipe.kind,
    totals: result.totals,
    limits: result.limits,
    issues: result.issues,
    changes: batch.commands.length,
    uses: affected.length,
    matched: result.sources.length,
    ...(recipe.kind === "mask" && {
      area: result.mask?.area,
      holes: result.mask?.holes,
      threshold: recipe.threshold,
      pivot: recipe.pivot,
    }),
  };
  if (editor && request.name === "collision.preview" && args.topic === "geometry") {
    const children = new Map(plan?.placement?.children.map((child) => [child.key, child.id]));

    return {
      result: {
        ...summary,
        parts: result.parts.map((part) => ({ ...part, child: children.get(part.key) })),
        items: result.costs,
        mesh: result.mesh,
        loops: result.mask?.loops,
      },
    };
  }
  const rows =
    args.topic === "geometry"
      ? geometryRows(result, args.part)
      : args.topic === "sources"
        ? result.sources.map((id) => ({ id }))
        : args.topic === "uses"
          ? affected.map((id) => ({ id }))
          : result.costs
              .filter((item) => !args.part || args.part === item.name)
              .map((item) => ({ id: item.name, ...item }));
  const query = { ...args, sourceDigest };
  const report = page(snapshot, query, rows, summary);
  checkSize(report);
  return { result: report };
}
