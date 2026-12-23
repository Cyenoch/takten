import type { AnimationData } from "@takten/animation";
import { parseTrackPath } from "@takten/animation/editing";
import { DocumentError, jsonPointer, type DocumentIssue, type ResolvedEntity } from "@takten/scene";

import type { NamedByData } from "./sceneCompiler";

/** Resolve the target of a clip in each occurrence, including named parts and nested players. */
export function validatePhysicsTracks(
  file: string,
  entities: ReadonlyMap<string, ResolvedEntity>,
  animations: Readonly<Record<string, AnimationData>>,
  references: readonly NamedByData[],
  folder: string,
): void {
  const issues: DocumentIssue[] = [];
  const parts = new Map<string, Map<string, ResolvedEntity>>();
  const players = new Map<string, Set<string>>();
  const pending: [string, string][] = [];
  function enqueue(root: string, asset: unknown) {
    const known = players.get(root)!;
    if (typeof asset !== "string" || !asset || known.has(asset)) return;
    known.add(asset);
    pending.push([root, asset]);
  }
  for (const { id, components } of entities.values()) {
    const player = components.AnimationPlayer;
    const machine = components.AnimationStateMachine;
    if (!player && !machine) continue;
    players.set(id, new Set());
    for (const asset of [player?.clip, player?.reset, machine?.machine, machine?.reset])
      enqueue(id, asset);
    parts.set(id, new Map());
  }
  if (!pending.length) return;
  for (const part of entities.values()) {
    const name = part.components.AnimationPart?.id;
    if (typeof name !== "string" || !name) continue;
    let parent = part.parent;
    while (parent !== null && !players.has(parent)) parent = entities.get(parent)!.parent;
    if (parent !== null) parts.get(parent)!.set(name, part);
  }

  for (const [root, asset] of pending) {
    const data = animations[asset];
    if (data?.kind === "machine") {
      // The animation format already enumerates clips and machines in nested blend trees.
      for (const reference of references) {
        if (reference.file === folder + asset) enqueue(root, reference.asset);
      }
      continue;
    }
    if (data?.kind !== "clip") continue;
    for (const path of Object.keys(data.tracks ?? {})) {
      const track = parseTrackPath(path)!;
      const target = track.part ? parts.get(root)?.get(track.part) : entities.get(root);
      if (!target) continue;
      const body = target.components.RigidBody3D;
      const dynamic =
        track.component === "Transform3D" && body && (body.type ?? "dynamic") === "dynamic";
      if (dynamic) {
        issues.push({
          file: folder + asset,
          path: jsonPointer(["tracks", path]),
          message: `${file} entity "${target.id}", ${path}: RigidBody3D owns the dynamic pose. Use a kinematic target or teleport`,
        });
      }
    }
    for (const { part, keys } of Object.values(data.clips ?? {})) {
      const target = parts.get(root)?.get(part);
      if (target?.components.AnimationPlayer) {
        for (const clip of Object.values(keys)) enqueue(target.id, clip);
      }
    }
  }

  if (issues.length) throw new DocumentError({ issues });
}
