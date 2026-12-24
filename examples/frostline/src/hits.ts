import type { App } from "@takten/core";
import {
  defineRawResource,
  defineRuntimeResource,
  NULL_ENTITY,
  Read,
  type EntityId,
} from "@takten/ecs";
import {
  createHitHistory,
  selectHitTime,
  type CapsulePose,
  type LagCompensation,
  type ViewEvidence,
} from "@takten/net";
import { CharacterMotor3D, Collider3D, Physics3DChanges } from "@takten/physics3d";
import { onSceneEnter } from "@takten/scene/runtime";
import { Transform3D } from "@takten/transform";
import { entrants, Soldier } from "./state";

export const coverLayer = { layers: 1 } as const;

interface TargetState {
  readonly history: LagCompensation;
  readonly placement: number;
  readonly revision: number;
  restore(): void;
  eligible(pose: CapsulePose): boolean;
}

export const Targets = defineRuntimeResource<"FrostlineTargets", TargetState>("FrostlineTargets", {
  onRestore: (targets) => targets.restore(),
  dispose: (targets) => targets.history.reset(),
});

const reasons = ["server", "requested", "clipped", "estimated", "latest", "cover-changed"] as const;
export type ShotReason = (typeof reasons)[number];

// Private authority input. An unchanged slot expires at the next step. Keep the
// measured evidence alongside the decision so a replay never consults a clock.
const fields = 13;
export const ShotViews = defineRawResource(
  "FrostlineShotViews",
  entrants * fields * Float64Array.BYTES_PER_ELEMENT,
);
function shotRow(app: App, slot: number) {
  if (slot >= entrants) throw new RangeError(`[frostline] invalid shot input slot ${slot}`);
  const { buffer, byteOffset } = app.world.rawResource(ShotViews);
  return new Float64Array(
    buffer,
    byteOffset + slot * fields * Float64Array.BYTES_PER_ELEMENT,
    fields,
  );
}

/** Called by the host with the actor it controls and server-observed timing before the step. */
export function approveShotView(app: App, actor: EntityId, evidence: ViewEvidence) {
  const targets = app.world.getResource(Targets);
  const latest = app.stepIndex;
  if (!targets.history.has(latest))
    throw new Error(`[frostline] no committed targets at ${latest}`);
  const slot = app.world.getField(actor, Soldier, "slot");
  const selected = selectHitTime(latest, targets.placement, Math.round(1 / app.stepDt), evidence);
  const decision =
    selected.tick < targets.revision
      ? { tick: latest, fraction: 0, reason: "cover-changed" as const }
      : selected;
  const timing = evidence.kind === "measured" ? evidence : undefined;
  shotRow(app, slot).set([
    actor,
    latest,
    decision.tick,
    decision.fraction,
    reasons.indexOf(decision.reason),
    targets.revision,
    evidence.kind === "measured" ? 1 : 0,
    timing?.requested?.tick ?? -1,
    timing?.requested?.fraction ?? 0,
    timing?.rttMs ?? 0,
    timing?.bufferMs ?? 0,
    timing?.waitMs ?? 0,
    timing?.jitterP95Ms ?? 0,
  ]);
  return decision;
}

export function shotView(app: App, targets: TargetState, actor: EntityId, slot: number) {
  const row = shotRow(app, slot);
  if (row[0] !== actor || row[1] !== app.stepIndex) {
    return {
      tick: app.stepIndex,
      fraction: 0,
      reason: "server" as const,
      revision: targets.revision,
    };
  }
  const tick = row[2]!;
  const fraction = row[3]!;
  const reason = reasons[row[4]!];
  const revision = row[5]!;
  const measured = row[6] === 1;
  if (revision !== targets.revision) {
    throw new Error(
      `[frostline] cover revision ${revision} differs from ${targets.revision} at ${app.stepIndex}`,
    );
  }
  if (!reason || (reason !== "server" && reason !== "latest" && !measured)) {
    throw new Error(`[frostline] missing hit evidence for actor ${actor} at ${app.stepIndex}`);
  }
  if (!targets.history.has(tick) || (fraction && !targets.history.has(tick + 1))) {
    throw new Error(
      `[frostline] insufficient hit history for actor ${actor} at ${tick}+${fraction}/256`,
    );
  }
  return { tick, fraction, reason, revision };
}

export function bindTargets(app: App) {
  const { world } = app;
  const history = createHitHistory(entrants);
  const fighters = world.query(
    Read(Soldier),
    Read(Transform3D),
    Read(Collider3D),
    Read(CharacterMotor3D),
  );
  const slots = Array.from({ length: entrants }, (_, id) => ({
    id,
    life: NULL_ENTITY as EntityId,
    jump: 0,
    alive: false,
    center: { x: 0, y: 0, z: 0 },
    radius: 0,
    halfHeight: 0,
  }));
  const poses: CapsulePose[] = [];
  let placement = 0;
  const changes = world.resource(Physics3DChanges).lastUnstable;
  function capture() {
    const tick = app.stepIndex;
    poses.length = 0;
    fighters.each((id, actor, at, collider, motor) => {
      const pose = slots[actor.slot];
      if (!pose) throw new Error(`[frostline] invalid soldier slot ${actor.slot} on ${id}`);
      if (pose.life !== id || motor.phase === "placement") pose.jump = tick;
      pose.life = id;
      pose.alive = actor.health > 0 && !collider.sensor;
      pose.center.x = at.x;
      pose.center.y = at.y;
      pose.center.z = at.z;
      pose.radius = collider.radius;
      pose.halfHeight = collider.halfHeight;
      poses.push(pose);
    });
    history.record(tick, poses);
  }
  function reset() {
    history.reset();
    placement = app.stepIndex;
    for (const pose of slots) pose.life = NULL_ENTITY;
  }
  function restore() {
    reset();
    capture();
  }
  app.onDispose(
    onSceneEnter(
      app,
      ({ context }) => {
        reset();
        context.onCleanup(reset);
        context.onCleanup(app.onAfterStep(capture, { committed: true }));
        if (app.isStepping) placement = app.stepIndex + 1;
        else capture();
      },
      { immediate: true },
    ),
  );

  function eligible(pose: CapsulePose) {
    const entity = slots[pose.id]!.life;
    return (
      entity === pose.life &&
      world.isActive(entity) &&
      world.has(entity, Soldier) &&
      world.getField(entity, Soldier, "slot") === pose.id &&
      world.getField(entity, Soldier, "health") > 0
    );
  }

  const targets = {
    history,
    restore,
    eligible,
    get placement() {
      return placement;
    },
    get revision() {
      return changes.get(0);
    },
  };
  world.setResource(Targets, targets);
  return targets;
}
