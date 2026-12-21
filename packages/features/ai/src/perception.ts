import {
  bool,
  defineComponent,
  defineEvent,
  eid,
  f64,
  NULL_ENTITY,
  Read,
  u16,
  u32,
  type EntityId,
  type SlotIndex,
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
      const sc = world.columns(Senses);
      const sSightRange = sc.sightRange;
      const sSightAngle = sc.sightAngle;
      const sLookX = sc.lookX;
      const sLookY = sc.lookY;
      const sTargets = sc.targets;
      const sBlockers = sc.blockers;
      const sMemory = sc.memory;
      const sEvery = sc.every;
      const sKnown = sc.known;
      const sTarget = sc.target;
      const sVisible = sc.visible;
      const sLastX = sc.lastX;
      const sLastY = sc.lastY;
      const sLastStep = sc.lastStep;
      const gc = world.columns(GlobalTransform2D);
      const gA = gc.a;
      const gB = gc.b;
      const gTx = gc.tx;
      const gTy = gc.ty;
      const pValid = world.columns(PrevGlobalTransform2D).valid;

      const seesKnown = (
        self: EntityId,
        sRow: number,
        sSlot: number,
        other: EntityId,
        dx: number,
        dy: number,
        distance: number,
      ): boolean => {
        if (distance > sSightRange[sRow]!) return false;
        const sightAngle = sSightAngle[sRow]!;
        if (sightAngle < Math.PI) {
          const lx = sLookX[sRow]!;
          const ly = sLookY[sRow]!;
          const turned = lx !== 0 || ly !== 0;
          const x = turned ? lx : gA[sSlot]!;
          const y = turned ? ly : gB[sSlot]!;
          const ahead = (dx * x + dy * y) / detHypot(x, y);
          if (ahead < distance * detCos(sightAngle)) return false;
        }
        const tx = gTx[sSlot]!;
        const ty = gTy[sSlot]!;
        const hit = physics.raycast(tx, ty, tx + dx, ty + dy, {
          layers: sBlockers[sRow]!,
          exclude: self,
        });
        return hit === null || hit.entity === other || hit.body === other;
      };
      /** Keeps the target it has while it sees it, or else takes the closest. */
      const look = (self: EntityId, sRow: number, sSlot: number): EntityId => {
        const tx = gTx[sSlot]!;
        const ty = gTy[sSlot]!;
        const curTarget = sTarget[sRow]! as EntityId;
        if (curTarget !== NULL_ENTITY && world.has(curTarget, GlobalTransform2D)) {
          const tSlot = world.slotOf(curTarget);
          const dx = gTx[tSlot]! - tx;
          const dy = gTy[tSlot]! - ty;
          if (seesKnown(self, sRow, sSlot, curTarget, dx, dy, detHypot(dx, dy))) return curTarget;
        }
        let best = NULL_ENTITY;
        let closest = Infinity;
        const near = physics.overlapCircle(tx, ty, sSightRange[sRow]!, {
          layers: sTargets[sRow]!,
          exclude: self,
        });
        for (let j = 0, m = near.length; j < m; j++) {
          const other = near[j]!;
          if (!world.has(other, GlobalTransform2D)) continue;
          const oSlot = world.slotOf(other);
          const dx = gTx[oSlot]! - tx;
          const dy = gTy[oSlot]! - ty;
          const distance = detHypot(dx, dy);
          if (distance >= closest || !seesKnown(self, sRow, sSlot, other, dx, dy, distance))
            continue;
          best = other;
          closest = distance;
        }
        return best;
      };
      return () => {
        const step = app.stepIndex;
        physics.batch(() => {
          const slots = query.slots();
          for (let i = 0, n = slots.length; i < n; i++) {
            const sSlot = slots[i]!;
            // Before its first propagation an entity has no place in the world yet.
            if (pValid[sSlot] === 0) continue;
            const self = world.entityAtSlot(sSlot as SlotIndex);
            const sRow = world.indexOf(self, Senses);
            const every = sEvery[sRow]!;
            if ((step + sSlot) % (every > 1 ? every : 1) !== 0) continue;
            const target = sTarget[sRow]! as EntityId;
            if (target !== NULL_ENTITY && !world.isActive(target)) {
              sTarget[sRow] = NULL_ENTITY;
            }
            const found = look(self, sRow, sSlot);
            if (found !== NULL_ENTITY) {
              sVisible[sRow] = 1;
              if (sKnown[sRow] === 0 || sTarget[sRow] !== found) wake(self);
              const fSlot = world.slotOf(found);
              sKnown[sRow] = 1;
              sTarget[sRow] = found;
              sLastX[sRow] = gTx[fSlot]!;
              sLastY[sRow] = gTy[fSlot]!;
              sLastStep[sRow] = step;
            } else {
              sVisible[sRow] = 0;
              if (sKnown[sRow] !== 0 && step - sLastStep[sRow]! > sMemory[sRow]!) {
                sKnown[sRow] = 0;
                sTarget[sRow] = NULL_ENTITY;
              }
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
