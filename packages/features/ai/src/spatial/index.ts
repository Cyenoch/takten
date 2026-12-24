import type { Plugin } from "@takten/core";
import {
  defineComponent,
  defineEvent,
  defineRuntimeResource,
  f64,
  NULL_ENTITY,
  type EntityId,
  type World,
} from "@takten/ecs";
import { Navigation3D, type Endpoint3D } from "@takten/navigation/spatial";
import { createHitBuffer3D, createOverlapBuffer3D, Physics3D } from "@takten/physics3d";
import { GlobalTransform3D } from "@takten/transform";
import type { Vec3 } from "@takten/math";
import {
  sense,
  senseFields,
  senseWork,
  observers,
  sightDefaults,
  sightQueue,
  type PerceptionBudget,
} from "../budget";

export const Senses3D = defineComponent(
  "Senses3D",
  {
    ...senseFields,
    sightRange: f64(20),
    lookZ: f64(),
    verticalAngle: f64(Math.PI / 4),
    lastZ: f64(0, { authoring: { role: "state" } }),
    /** Vertical offset from body origin to walkable surface for path hearing. */
    footOffset: f64(),
  },
  { storage: "sparse", capacity: 256 },
);

export const Noise3D = defineEvent(
  "Noise3D",
  () => ({ x: 0, y: 0, z: 0, radius: 0, source: NULL_ENTITY as EntityId }),
  (event) => {
    event.x = event.y = event.z = event.radius = 0;
    event.source = NULL_ENTITY;
  },
);

export function makeNoise3D(
  world: World,
  point: Vec3,
  radius: number,
  source: EntityId = NULL_ENTITY,
) {
  world.events.emit(Noise3D, (event) => {
    event.x = point.x;
    event.y = point.y;
    event.z = point.z;
    event.source = source;
    event.radius = radius;
  });
}
const Perception3D = defineRuntimeResource<"Perception3D", ReturnType<typeof sense>>(
  "Perception3D",
  { onRestore: (activity) => activity.restore() },
);
export function perceptionStats3D(world: World) {
  return world.getResource(Perception3D).stats;
}

function endpoint(point: Vec3, profile: { radius: number; height: number }): Endpoint3D {
  return {
    point: [point.x, point.y, point.z],
    horizontal: profile.radius,
    vertical: profile.height,
  };
}

export function perception3DPlugin(options: Partial<PerceptionBudget> = {}): Plugin {
  const limits = { ...sightDefaults, ...options };
  const work = senseWork("Perception3D", limits);
  return {
    name: "perception3d",
    requires: ["transform", "physics3d"],
    build(b) {
      b.component(Senses3D).event(Noise3D).resource(work, Perception3D);
      const queue = sightQueue(b, "PendingSight3D");
      b.onRemove(Senses3D, ({ world }, id) => world.getResource(Perception3D).detach(id));
      b.system("preUpdate", "perception3d.look", (app) => {
        const { world } = app;
        const physics = app.get(Physics3D);
        const nearShape = { shape: "sphere" as const, radius: 0 };
        const nearFilter = { layers: 0, exclude: NULL_ENTITY as EntityId };
        let nearBuffer = createOverlapBuffer3D(64);
        const nearResult: EntityId[] = [];
        const blockerDir = { x: 0, y: 0, z: 0 };
        const blockerExclude: [EntityId, EntityId] = [NULL_ENTITY, NULL_ENTITY];
        const blockerFilter = { layers: 0, exclude: blockerExclude };
        const blockerHit = createHitBuffer3D();
        const activity = sense(
          app,
          {
            ...observers(world.query(Senses3D)),
            pose(id) {
              if (!world.isActive(id) || !world.has(id, GlobalTransform3D)) return;
              const m = world.get(id, GlobalTransform3D);
              return { x: m.m03, y: m.m13, z: m.m23, forward: { x: -m.m02, y: -m.m12, z: -m.m22 } };
            },
            near(self, at, s) {
              nearShape.radius = s.sightRange;
              nearFilter.layers = s.targets;
              nearFilter.exclude = self;
              if (physics.overlapInto(nearShape, at, nearBuffer, nearFilter) === "overflow") {
                nearBuffer = createOverlapBuffer3D(nearBuffer.required);
                physics.overlapInto(nearShape, at, nearBuffer, nearFilter);
              }
              nearResult.length = nearBuffer.count;
              for (let i = 0; i < nearBuffer.count; i++) {
                nearResult[i] = nearBuffer.bodies[i]! as EntityId;
              }
              return nearResult;
            },
            blocker(self, target, at, to, s, distance) {
              blockerDir.x = to.x - at.x;
              blockerDir.y = to.y - at.y;
              blockerDir.z = to.z - at.z;
              blockerExclude[0] = self;
              blockerExclude[1] = target;
              blockerFilter.layers = s.blockers;
              return physics.rayFirst(at, blockerDir, distance, blockerHit, blockerFilter)
                ? blockerHit.body
                : NULL_ENTITY;
            },
            noises: (visit) => world.events.peek(Noise3D, visit),
            version: () => app.get(Navigation3D).revision,
            canExtend(from, to) {
              const nav = app.get(Navigation3D);
              const start = nav.locate(endpoint(from, nav.profile));
              const end = nav.locate(endpoint(to, nav.profile));
              return (
                start.status === "located" &&
                end.status === "located" &&
                start.polygon === end.polygon
              );
            },
            search(from, to, cost) {
              const nav = app.get(Navigation3D);
              const search = nav.beginHearing({
                from: endpoint(from, nav.profile),
                to: endpoint(to, nav.profile),
              });
              return {
                validSince: (version) => search?.validSince(version) ?? false,
                advance(budget, current) {
                  if (!search) return { used: 0, heard: false };
                  const step = search.advance(budget, endpoint(current, nav.profile));
                  const { result, used } = step;
                  if (result === undefined) return { used, heard: undefined };
                  return {
                    used,
                    capacity: result.status === "capacity",
                    heard:
                      result.status === "complete" &&
                      "extra" in step &&
                      result.cost + step.extra <= cost,
                  };
                },
              };
            },
          },
          limits,
          work,
          queue,
        );
        world.setResource(Perception3D, activity);
        return () => {
          if (physics.stepIndex !== undefined) activity.look();
        };
      });
      b.system(
        "last",
        "perception3d.listen",
        (app) => () => app.world.getResource(Perception3D).listen(),
      );
    },
  };
}
