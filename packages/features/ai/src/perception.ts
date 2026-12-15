import {
  bool,
  defineComponent,
  defineEvent,
  eid,
  entitySlot,
  f64,
  NULL_ENTITY,
  Read,
  u16,
  u32,
  type EntityId,
  type World,
} from "@takten/ecs";
import type { App, Plugin } from "@takten/core";
import { detCos, detHypot } from "@takten/math";
import { Navigation } from "@takten/navigation";
import { Physics2D } from "@takten/physics2d";
import { GlobalTransform2D, PrevGlobalTransform2D } from "@takten/transform";

import { AiAgent } from "./components";

/** Eyes, ears and the memory of where the target was last. Set the first part; the engine writes the rest. */
export const Senses = defineComponent(
  "Senses",
  {
    sightRange: f64(200),
    /** Radians to each side of where the entity looks. PI sees all around. */
    sightAngle: f64(Math.PI / 3),
    /** Where it looks, as a direction in the world of any length. 0, 0 looks along the entity's x axis. */
    lookX: f64(0),
    lookY: f64(0),
    /** Collider layers to look for, and those that block the view. */
    targets: u32(2),
    blockers: u32(1),
    /** Factor on the radius of noises; 0 is deaf. */
    hearing: f64(1),
    /** Noises travel along the paths of `Navigation` instead of through walls. */
    hearAlongPaths: bool(false),
    /** Steps until a target that is neither seen nor heard is forgotten. */
    memory: u32(180),
    /** Looks every this many steps, in turns with the others. */
    every: u16(6),

    /** There is something to remember: the fields below mean something. */
    known: bool(false),
    /** Who it was; null when that is not known or it no longer exists. */
    target: eid(),
    /** The target was in view at the last look. */
    visible: bool(false),
    /** Where and in which step it was last seen or heard. */
    lastX: f64(0),
    lastY: f64(0),
    lastStep: u32(0),
  },
  { storage: "sparse", capacity: 1024 },
);

/** Something that can be heard. Emit it in or after `update`, e.g. with `makeNoise`. */
export const Noise = defineEvent(
  "Noise",
  () => ({ x: 0, y: 0, radius: 0, source: NULL_ENTITY as EntityId }),
  (ev) => {
    ev.x = 0;
    ev.y = 0;
    ev.radius = 0;
    ev.source = NULL_ENTITY;
  },
);

/** `source` does not hear it itself and becomes the target of those who do. */
export function makeNoise(
  world: World,
  x: number,
  y: number,
  radius: number,
  source: EntityId = NULL_ENTITY,
): void {
  world.events.emit(Noise, (ev) => {
    ev.x = x;
    ev.y = y;
    ev.radius = radius;
    ev.source = source;
  });
}

/** Clears the memory, e.g. after the last known position was searched. */
export function forget(world: World, entity: EntityId): void {
  world.set(entity, Senses, { known: false, visible: false, target: NULL_ENTITY });
}

/** Wakes an agent that has a new target. Perception also works without `aiPlugin`. */
function createWake(app: App): (entity: EntityId) => void {
  if (!app.plugins.includes("ai")) return () => {};
  const field = app.world.field(AiAgent, "wake");
  return (entity) => {
    if (field.has(entity)) field.set(entity, true);
  };
}

/**
 * Looks in `preUpdate` and listens in `last`. Add it before `aiPlugin`, so that agents decide on what they have just
 * seen. Views are blocked by colliders of `Physics2D`.
 */
export const perceptionPlugin: Plugin = {
  name: "perception",
  requires: ["transform", "physics2d"],
  build(b) {
    b.component(Senses).event(Noise);

    b.system("preUpdate", "perception.look", (app) => {
      const { world } = app;
      const physics = app.get(Physics2D);
      const wake = createWake(app);
      const query = world.query(Senses, Read(GlobalTransform2D), Read(PrevGlobalTransform2D));
      const [senses, at, previous] = query.cursors;
      const place = {
        x: world.field(GlobalTransform2D, "tx"),
        y: world.field(GlobalTransform2D, "ty"),
      };

      const sees = (self: EntityId, other: EntityId): boolean => {
        if (!place.x.has(other)) return false;
        const dx = place.x.get(other) - at.tx;
        const dy = place.y.get(other) - at.ty;
        const distance = detHypot(dx, dy);
        if (distance > senses.sightRange) return false;
        if (senses.sightAngle < Math.PI) {
          const turned = senses.lookX !== 0 || senses.lookY !== 0;
          const x = turned ? senses.lookX : at.a;
          const y = turned ? senses.lookY : at.b;
          const ahead = (dx * x + dy * y) / detHypot(x, y);
          if (ahead < distance * detCos(senses.sightAngle)) return false;
        }
        const hit = physics.raycast(at.tx, at.ty, at.tx + dx, at.ty + dy, {
          layers: senses.blockers,
          exclude: self,
        });
        return hit === null || hit.entity === other || hit.body === other;
      };
      /** Keeps the target it has while it sees it, or else takes the closest. */
      const look = (self: EntityId): EntityId => {
        if (senses.target !== NULL_ENTITY && sees(self, senses.target)) return senses.target;
        const layers = senses.targets;
        let best = NULL_ENTITY;
        let closest = Infinity;
        const near = physics.overlapCircle(at.tx, at.ty, senses.sightRange, {
          layers,
          exclude: self,
        });
        for (const other of near) {
          if (!place.x.has(other)) continue;
          const distance = detHypot(place.x.get(other) - at.tx, place.y.get(other) - at.ty);
          if (distance >= closest || !sees(self, other)) continue;
          best = other;
          closest = distance;
        }
        return best;
      };
      return () => {
        const step = app.stepIndex;
        physics.batch(() => {
          for (let i = 0, n = query.count(); i < n; i++) {
            const self = query.seek(i);
            // Before its first propagation an entity has no place in the world yet.
            if (!previous.valid || (step + entitySlot(self)) % Math.max(1, senses.every) !== 0)
              continue;
            if (senses.target !== NULL_ENTITY && !world.isActive(senses.target)) {
              senses.target = NULL_ENTITY;
            }
            const found = look(self);
            senses.visible = found !== NULL_ENTITY;
            if (senses.visible) {
              if (!senses.known || senses.target !== found) wake(self);
              senses.known = true;
              senses.target = found;
              senses.lastX = place.x.get(found);
              senses.lastY = place.y.get(found);
              senses.lastStep = step;
            } else if (senses.known && step - senses.lastStep > senses.memory) {
              senses.known = false;
              senses.target = NULL_ENTITY;
            }
          }
        });
      };
    });

    b.system("last", "perception.listen", (app) => {
      const { world } = app;
      const query = world.query(Senses, Read(GlobalTransform2D));
      const [senses, at] = query.cursors;
      const wake = createWake(app);
      return () => {
        if (world.events.count(Noise) === 0) return;
        for (let i = 0, n = query.count(); i < n; i++) {
          const self = query.seek(i);
          if (senses.visible || senses.hearing <= 0) continue;
          let closest = Infinity;
          world.events.peek(Noise, (noise) => {
            if (noise.source === self) return;
            const reach = noise.radius * senses.hearing;
            const distance = detHypot(noise.x - at.tx, noise.y - at.ty);
            if (distance > reach || distance >= closest) return;
            if (senses.hearAlongPaths) {
              const options = { maxCost: reach };
              if (!app.get(Navigation).findPath(at.tx, at.ty, noise.x, noise.y, options)) return;
            }
            closest = distance;
            if (!senses.known) wake(self);
            senses.known = true;
            senses.target = noise.source;
            senses.lastX = noise.x;
            senses.lastY = noise.y;
            senses.lastStep = app.stepIndex;
          });
        }
      };
    });
  },
};
