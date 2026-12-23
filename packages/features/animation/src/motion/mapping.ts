import { unitRotation } from "./curves";
import { motionOrder } from "./pose";
import type {
  ImportedMotionRig,
  MotionClip,
  MotionInspection,
  MotionRig,
  MotionTarget,
} from "./types";

function sameRest(a: MotionTarget, b: MotionTarget) {
  // A rotation can cancel two negative scales until a channel replaces just one of them.
  const left = a.restLocal;
  const right = b.restLocal;
  if (
    left.translation.some((value, i) => Math.fround(value) !== Math.fround(right.translation[i]!))
  )
    return false;
  if (left.scale.some((value, i) => Math.fround(value) !== Math.fround(right.scale[i]!)))
    return false;
  const q = unitRotation(left.rotation);
  const r = unitRotation(right.rotation);
  const sign = q.reduce((dot, value, i) => dot + value * r[i]!, 0) < 0 ? -1 : 1;
  // Rebuilding matrices after normalization can flip the rounding residue at a quarter turn.
  return q.every((value, i) => Math.fround(value) === Math.fround(sign * r[i]!));
}

function bindSignature(target: MotionTarget) {
  return target.skins
    .map((skin) => skin.inverseBind.map(Math.fround).join(","))
    .sort()
    .join("|");
}

/** Membership in a skin is independent of its local joint slot and the skin array order. */
function skinGroups(rig: ImportedMotionRig, mapping: Record<string, string>, destination: boolean) {
  const groups = new Map<number, string[]>();
  for (const [id, key] of Object.entries(mapping)) {
    for (const { skin, inverseBind } of rig.targets[destination ? key : id]!.skins) {
      const members = groups.get(skin) ?? [];
      members.push(JSON.stringify([id, inverseBind.map(Math.fround)]));
      groups.set(skin, members);
    }
  }
  return JSON.stringify([...groups.values()].map((group) => JSON.stringify(group.sort())).sort());
}

type MappingOptions = {
  scene?: string;
  mapping?: Readonly<Record<string, string>>;
  required?: readonly string[];
  rebind?: boolean;
};

export function mapImported(
  source: ImportedMotionRig,
  destination: ImportedMotionRig,
  options: MappingOptions,
) {
  const targets = Object.entries(destination.targets);
  const byIndex = new Map(targets.map((entry) => [entry[1].index, entry]));
  const byParent = new Map<string | undefined, typeof targets>();
  for (const entry of targets) {
    const parent = entry[1].parent;
    const children = byParent.get(parent) ?? [];
    children.push(entry);
    byParent.set(parent, children);
  }
  const result: Record<string, string> = Object.create(null);
  const used = new Set<string>();
  const selected = new Set<string>();
  for (const target of options.required ?? Object.keys(source.targets)) {
    let cursor: string | undefined = target;
    while (cursor && !selected.has(cursor)) {
      if (!Object.hasOwn(source.targets, cursor))
        throw new Error("Missing source target " + cursor);
      selected.add(cursor);
      cursor = source.targets[cursor]!.parent;
    }
  }
  for (const id of Object.keys(options.mapping ?? {})) {
    if (!selected.has(id)) throw new Error(id + ": mapping outside selected chains");
  }
  for (const id of motionOrder(source)) {
    if (!selected.has(id)) continue;
    const old = source.targets[id]!;
    const explicit =
      options.mapping && Object.hasOwn(options.mapping, id) ? options.mapping[id] : undefined;
    if (options.rebind && explicit) {
      if (!Object.hasOwn(destination.targets, explicit))
        throw new Error(id + ": missing replacement " + explicit);
      if (used.has(explicit)) throw new Error(id + ": duplicate destination " + explicit);
      result[id] = explicit;
      used.add(explicit);
      continue;
    }
    const parent = old.parent ? result[old.parent] : undefined;
    const scene = options.scene;
    const exact = source.digest === destination.digest;
    const indexed = byIndex.get(old.index);
    const candidates =
      exact && !explicit ? (indexed ? [indexed] : []) : (byParent.get(parent) ?? []);
    const matches = candidates.filter(([key, node]) => {
      if (node.parent !== parent || node.role !== old.role) return false;
      if (
        scene
          ? !node.scenes.includes(scene)
          : !old.scenes.every((name) => node.scenes.includes(name))
      )
        return false;
      if (explicit) return key === explicit;
      if (exact)
        return (
          old.index === node.index && old.label === node.label && old.externalId === node.externalId
        );
      return old.externalId ? node.externalId === old.externalId : node.label === old.label;
    });
    const compatible = matches.filter(
      ([, node]) =>
        sameRest(old, node) &&
        (scene !== undefined ||
          (bindSignature(old) === bindSignature(node) &&
            (old.restLocal.weights?.length ?? 0) === (node.restLocal.weights?.length ?? 0))),
    );
    if (compatible.length !== 1) {
      const reason = compatible.length
        ? "ambiguous targets " + compatible.map(([key]) => key).join(", ")
        : matches.length
          ? "incompatible rest transform (local TRS), morphs or inverse bind"
          : "missing target or incompatible ancestry";
      throw new Error(id + " (" + old.label + "): " + reason + "; explicit remap required");
    }
    const key = compatible[0]![0];
    if (used.has(key)) throw new Error(id + ": duplicate destination " + key);
    result[id] = key;
    used.add(key);
  }
  const unchanged = options.rebind
    ? Object.fromEntries(
        Object.entries(result).filter(([id]) => !Object.hasOwn(options.mapping!, id)),
      )
    : result;
  if (
    !options.scene &&
    skinGroups(source, unchanged, false) !== skinGroups(destination, unchanged, true)
  ) {
    throw new Error("Incompatible skin membership or inverse binds; explicit remap required");
  }
  return result;
}

/** Resolve against source nodes, before the compiler assigns node_N names. */
export function resolveMotionTargets(
  rig: MotionRig,
  inspection: MotionInspection,
  required?: readonly string[],
): Record<string, number> {
  if (rig.kind === "imported") {
    const mapping = mapImported(rig, inspection.rig, { required });
    return Object.fromEntries(
      Object.entries(mapping).map(([id, key]) => [id, inspection.targets[key]!.index]),
    );
  }
  const nodes = Object.values(inspection.targets);
  return Object.fromEntries(
    Object.keys(rig.joints).map((id) => {
      const found = nodes.filter(
        (target) => target.label === id && target.scenes.includes("Model"),
      );
      if (found.length !== 1)
        throw new Error(id + ": expected one voxel transform, got " + found.length);
      return [id, found[0]!.index];
    }),
  );
}

export type MotionCopyOptions = {
  name: string;
  scene: string;
  targets?: readonly string[];
  mapping?: Readonly<Record<string, string>>;
};

/** Materialize a take, including a report of every excluded channel. */
export function copyMotionClip(
  clip: MotionClip,
  source: ImportedMotionRig,
  destination: ImportedMotionRig,
  options: MotionCopyOptions,
) {
  const same = source.digest === destination.digest;
  const selected = options.targets && new Set(options.targets);
  for (const target of selected ?? []) {
    if (!clip.tracks.some((track) => track.target === target))
      throw new Error(clip.name + ": missing source channel for " + target);
  }
  const omitted: string[] = [];
  const tracks = clip.tracks.filter((t) => {
    if (
      (selected && !selected.has(t.target)) ||
      (!same && (t.path === "weights" || source.targets[t.target]?.role === "mesh"))
    ) {
      omitted.push(t.target + "." + t.path);
      return false;
    }
    return true;
  });
  if (!tracks.length) throw new Error(clip.name + ": no compatible channels selected");
  for (const track of tracks) {
    if (!source.targets[track.target]?.scenes.includes(clip.scene))
      throw new Error(clip.name + ": " + track.target + " outside source scene " + clip.scene);
  }
  const mapping = mapImported(source, destination, {
    ...options,
    required: tracks.map((t) => t.target),
  });
  const take: MotionClip = {
    ...clip,
    name: options.name,
    scene: options.scene,
    tracks: tracks.map((t) => ({ ...structuredClone(t), target: mapping[t.target]! })),
  };
  return { clip: take, mapping, omitted };
}
