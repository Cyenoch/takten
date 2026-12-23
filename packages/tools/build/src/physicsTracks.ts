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
  const platforms = new Map<string, string>();
  const pending: [string, string][] = [];
  function enqueue(root: string, asset: unknown) {
    const known = players.get(root)!;
    if (typeof asset !== "string" || !asset || known.has(asset)) return;
    known.add(asset);
    pending.push([root, asset]);
  }
  for (const { id, components } of entities.values()) {
    const drive = components.KinematicDrive2D;
    if (drive && typeof drive.driver === "string") {
      platforms.set(id, id);
      let driver = entities.get(drive.driver);
      while (driver) {
        platforms.set(driver.id, id);
        driver = driver.parent ? entities.get(driver.parent) : undefined;
      }
    }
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
    const actor = entities.get(root)!.components;
    const part = actor.RootMotion2D?.part ?? "";
    const platform = platforms.get(root);
    const drive = platform && entities.get(platform)!.components.KinematicDrive2D;
    const extracts = drive && drive.driver === root && drive.source === "clip";
    let extracted = false;
    for (const path of Object.keys(data.tracks ?? {})) {
      const track = parseTrackPath(path)!;
      if (
        extracts &&
        track.part === part &&
        track.component === "Transform2D" &&
        ["x", "y", "rotation"].includes(track.field)
      ) {
        extracted = true;
        continue;
      }
      const target = track.part ? parts.get(root)?.get(track.part) : entities.get(root);
      if (!target) continue;
      const deck = platforms.get(target.id);
      if (deck && ["Transform2D", "Velocity2D", "PathFollow"].includes(track.component)) {
        issues.push({
          file: folder + asset,
          path: jsonPointer(["tracks", path]),
          message: `${file} platform "${deck}": ${asset} ${path} conflicts with KinematicDrive2D on "${target.id}"`,
        });
      }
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
    if (extracts && actor.AnimationPlayer?.clip === asset && !extracted)
      issues.push({
        file: folder + asset,
        path: "/tracks",
        message: `${file} platform "${platform}", driver "${root}": ${asset} needs a simulation root Transform2D track`,
      });
    for (const { part, keys } of Object.values(data.clips ?? {})) {
      const target = parts.get(root)?.get(part);
      if (target?.components.AnimationPlayer) {
        for (const clip of Object.values(keys)) enqueue(target.id, clip);
      }
    }
  }

  if (issues.length) throw new DocumentError({ issues });
}
