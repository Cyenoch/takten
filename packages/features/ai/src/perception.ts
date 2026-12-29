import {
  defineComponent,
  defineEvent,
  NULL_ENTITY,
  type EntityId,
  type World,
  defineRuntimeResource,
} from "@takten/ecs";
import type { Plugin } from "@takten/core";
import { Navigation } from "@takten/navigation";
import { Physics2D } from "@takten/physics2d";
import { GlobalTransform2D, PrevGlobalTransform2D } from "@takten/transform";
import {
  sense,
  senseWork,
  senseFields,
  observers,
  sightDefaults,
  sightQueue,
  type PerceptionBudget,
} from "./budget";

export const Senses = defineComponent("Senses", senseFields, { storage: "sparse", capacity: 1024 });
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
  world.set(entity, Senses, {
    known: false,
    evidence: "none",
    visible: false,
    target: NULL_ENTITY,
  });
}

const Perception2D = defineRuntimeResource<"Perception2D", ReturnType<typeof sense>>(
  "Perception2D",
  { onRestore: (activity) => activity.restore() },
);
export function perceptionStats(world: World) {
  return world.getResource(Perception2D).stats;
}

export function perceptionPlugin(options?: Partial<PerceptionBudget>): Plugin {
  const limits = { ...sightDefaults, ...options };
  const work = senseWork("Perception2D", limits, options === undefined);
  return {
    name: "perception",
    requires: ["transform", "physics2d"],
    build(b) {
      b.component(Senses).event(Noise).resource(work, Perception2D);
      const queue = options && sightQueue(b, "PendingSight2D");
      if (queue) b.onRemove(Senses, ({ world }, id) => world.getResource(Perception2D).detach(id));

      b.system("preUpdate", "perception.look", (app) => {
        const { world } = app;
        const physics = app.get(Physics2D);
        const activity = sense(
          app,
          {
            ...observers(world.query(Senses)),
            pose(id) {
              if (
                !world.isActive(id) ||
                !world.has(id, GlobalTransform2D) ||
                !world.has(id, PrevGlobalTransform2D) ||
                !world.getField(id, PrevGlobalTransform2D, "valid")
              )
                return;
              const { tx, ty, a, b } = world.get(id, GlobalTransform2D);
              return { x: tx, y: ty, z: 0, forward: { x: a, y: b, z: 0 } };
            },
            near: (self, at, s) =>
              physics.overlapCircle(at.x, at.y, s.sightRange, { layers: s.targets, exclude: self }),
            blocker(self, target, at, to, s) {
              const hit = physics.raycast(at.x, at.y, to.x, to.y, {
                layers: s.blockers,
                exclude: [self, target],
              });
              return hit?.body ?? NULL_ENTITY;
            },
            noises: (visit) => world.events.peek(Noise, (n) => visit({ ...n, z: 0 })),
            version: () => app.get(Navigation).version,
            canExtend: (from, to) => app.get(Navigation).lineOfSight(from.x, from.y, to.x, to.y),
            search(from, to, cost, workspace) {
              const nav = app.get(Navigation);
              const search = nav.beginReachability(from.x, from.y, to.x, to.y, cost, workspace);
              return {
                validSince: (version) => version === nav.version && !search.lost,
                advance(budget, current) {
                  const before = search.nodes;
                  const heard = search.advance(before + budget);
                  const moved = current.x !== to.x || current.y !== to.y;
                  return {
                    used: search.nodes - before,
                    heard: heard && (!moved || search.reaches(current.x, current.y)),
                  };
                },
              };
            },
          },
          limits,
          work,
          queue,
        );
        world.setResource(Perception2D, activity);
        return () => physics.batch(activity.look);
      });
      b.system(
        "last",
        "perception.listen",
        (app) => () => app.world.getResource(Perception2D).listen(),
      );
    },
  };
}
