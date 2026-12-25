import type { App } from "@takten/core";
import { defineRuntimeResource, Read, type EntityId } from "@takten/ecs";
import { detCos, detSin } from "@takten/math";
import { createHitHistory, selectHitTime, type CapsulePose, type ViewEvidence } from "@takten/net";
import { Physics3D, Physics3DChanges, Collider3D, createHitBuffer3D } from "@takten/physics3d";
import { Transform3D } from "@takten/transform";
import { hitZones, Motion } from "./control";
import { entrants, Life, Member } from "./match";

// Upright landmarks in hitZones order. Y is measured from the feet in metres.
// [lateral, radius, standing centre/half segment, crouched centre/half segment]
const landmarks = [
  [0, 0.15, 1.49, 0, 0.93, 0],
  [0, 0.215, 1.01, 0.14, 0.59, 0.04],
  [-0.31, 0.095, 1.02, 0.17, 0.58, 0.09],
  [0.31, 0.095, 1.02, 0.17, 0.58, 0.09],
  [-0.12, 0.11, 0.37, 0.24, 0.22, 0.09],
  [0.12, 0.11, 0.37, 0.24, 0.22, 0.09],
] as const;

export type Targets = ReturnType<typeof bindHitboxes>;
export const Hitboxes = defineRuntimeResource<"RoyaleHitboxes", Targets>("RoyaleHitboxes", {
  onRestore: (targets) => targets.restore(),
  dispose: (targets) => targets.dispose(),
});

/** Bind at placement. Replaying the authority prefix repopulates the history after restore. */
export function bindHitboxes(app: App) {
  const { world } = app;
  const physics = app.get(Physics3D);
  const history = createHitHistory(entrants, hitZones.length);
  const actors = world.query(
    Read(Member),
    Read(Life),
    Read(Motion),
    Read(Transform3D),
    Read(Collider3D),
  );
  const entities = new Map<number, EntityId>();
  const slots = Array.from({ length: entrants * hitZones.length }, (_, i) => ({
    id: 0,
    life: 0,
    jump: 0,
    alive: true,
    shapeKey: i % hitZones.length,
    center: { x: 0, y: 0, z: 0 },
    radius: 0,
    halfHeight: 0,
  }));
  const poses: CapsulePose[] = [];
  let placement = app.stepIndex;
  function capture() {
    entities.clear();
    poses.length = 0;
    actors.each((id, member, life, motion, at, collider) => {
      entities.set(member.actor, id);
      if (collider.sensor || (life.phase !== "alive" && life.phase !== "downed")) return;
      const half = physics.character(id)?.halfHeight ?? collider.halfHeight;
      // The authored collider stays at standing height while the motor holds a reduced capsule.
      const low = half < collider.halfHeight;
      const feet = at.y - half - collider.radius;
      const cos = detCos(motion.yaw),
        sin = detSin(motion.yaw);
      for (const [side, radius, y, height, lowY, lowHeight] of landmarks) {
        const pose = slots[poses.length]!;
        pose.id = member.actor;
        pose.life = life.life;
        pose.jump = life.segment;
        pose.center.x = at.x + cos * side;
        pose.center.y = feet + (low ? lowY : y);
        pose.center.z = at.z - sin * side;
        pose.radius = radius;
        pose.halfHeight = low ? lowHeight : height;
        poses.push(pose);
      }
    });
    history.record(app.stepIndex, poses);
  }
  function eligible(pose: CapsulePose) {
    const id = entities.get(pose.id);
    if (id === undefined || !world.isActive(id) || world.getField(id, Member, "actor") !== pose.id)
      return false;
    return world.read(
      id,
      Life,
      (life) =>
        life.life === pose.life &&
        life.segment === pose.jump &&
        life.protectedUntil <= app.stepIndex &&
        (life.phase === "alive"
          ? life.health > 0
          : life.phase === "downed" && life.downedHealth > 0),
    );
  }
  function restore() {
    history.reset();
    placement = app.stepIndex;
    capture();
  }
  if (world.hasResource(Hitboxes)) world.getResource(Hitboxes).dispose();
  capture();
  const stop = app.onAfterStep(capture, { committed: true });
  const targets = {
    world,
    physics,
    history,
    eligible,
    cover: createHitBuffer3D(),
    entity: (actor: number) => entities.get(actor)!,
    get latest() {
      return app.stepIndex;
    },
    get placement() {
      return placement;
    },
    get revision() {
      return world.resource(Physics3DChanges).lastUnstable.get(0);
    },
    restore,
    dispose() {
      stop();
      history.reset();
      entities.clear();
    },
  };
  world.setResource(Hitboxes, targets);
  return targets;
}

/** Store this decision with the accepted shot, before aiming or casting any pellets. */
export function shotView({ latest, placement, revision }: Targets, evidence: ViewEvidence) {
  const selected = selectHitTime(latest, placement, 60, evidence);
  return selected.tick < revision
    ? { tick: latest, fraction: 0, reason: "cover-changed" as const, revision }
    : { ...selected, revision };
}
