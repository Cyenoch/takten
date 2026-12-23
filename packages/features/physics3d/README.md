# @takten/physics3d

Add the simulation independently of the renderer. This complete headless entry runs under Bun. In a game, use the same builder with the platform supplied by the game host.

```ts
import { buildApp, createApp } from "@takten/core";
import { Collider3D, Physics3D, RigidBody3D, physics3dPlugin } from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { headlessPlatform } from "@takten/platform/headless";
import { addTransform3D, Transform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";

const builder = createApp({ maxEntities: 32, deterministic: true, rollback: true })
  .use(transformPlugin)
  .use(physics3dPlugin({ backend: rapierPhysics3d() }));

const example = Effect.gen(function* () {
  const app = yield* buildApp(builder);
  const { world } = app;
  const floor = world.spawn();
  addTransform3D(world, floor, { y: -0.5 });
  world.add(floor, RigidBody3D, { type: "fixed" });
  world.add(floor, Collider3D, { hx: 4, hz: 4 });

  const crate = world.spawn();
  addTransform3D(world, crate, { y: 2 });
  world.add(crate, RigidBody3D);
  world.add(crate, Collider3D);
  app.stepN(180);
  const physics = app.get(Physics3D);
  return { y: world.get(crate, Transform3D).y, contacts: physics.pairs().length };
});

const platform = headlessPlatform({ readFile: (path) => Bun.file(path).bytes() });
const result = await Effect.runPromise(Effect.scoped(Effect.provide(example, platform)));
if (Math.abs(result.y - 0.5) > 0.01 || result.contacts !== 1) throw new Error("Landing failed");
```

## Fixed steps

When the physics system is disabled, `physics.stepIndex` stays at the last solved boundary, or remains undefined until the first solve. Restoring a checkpoint preserves that boundary.

Use a right-handed frame with +Y up and −Z forward. Distances use metres, time uses seconds, rotation uses radians and mass uses kilograms. Gravity defaults to (0, −9.81, 0). Set `settings.substeps` to subdivide a fixed step. Dynamic and kinematic bodies are spatial roots. Fixed bodies can follow a rigid parent. Keep the physical chain at unit scale and put scaled models on visual children.

Give a new body an optional `Velocity3D` for its initial motion. Physics publishes linear velocity, angular velocity and sleep after each step. Use `force` and `torque` for one step, `impulse` for one instantaneous change, and `wake` to leave sleep. A third argument to `impulse` supplies a world-space application point. Set the translation and rotation lock masks by adding X = 1, Y = 2, Z = 4. Locking a dynamic axis discards its existing velocity. Unlocking starts that axis at rest. A fixed body publishes zero motion if it has `Velocity3D`. Changing world gravity wakes dynamic bodies with nonzero `gravityScale`. Enable `ccd` on fast projectiles.

Move kinematics with `target` or their local pose before physics. Use `teleport(body, pose, "clear")` or `"keep"` to snap the branch and choose whether to preserve velocity. Supply a unit quaternion as `qx, qy, qz, qw`. The default orientation is identity. Dynamic poses belong to physics after placement.

Give a compound body one collider per child. Sensors have zero mass. Both 16-bit membership masks must intersect the other collider's filter. A dynamic assembly needs positive solid mass. Use small convex shapes for moving props and reserve indexed surfaces and heightfields for fixed structures.

## Events and queries

During update, queries read the previous commit. Post-update sees the new step. A restore immediately replaces that result, including at the same tick. Before the first commit, `stepIndex` is undefined and scene queries throw.

Read `pairs()` for active contacts. Subscribe to `PhysicsTransition3D` for transitions in subdivision order. Its `kind` is `contactBegin`, `contactEnd`, `sensorEnter` or `sensorExit`. Exits precede entries within a subdivision. The normal points from the lower collider id to the higher one. Read measurements only when present. Event payloads are pooled. Use `onFinalEvent` from `@takten/net` for effects that should play once after correction.

```ts
const physics = app.get(Physics3D);
const origin = { x: 0, y: 3, z: 0 };
const down = { x: 0, y: -1, z: 0 };
const probe = { shape: "sphere", radius: 0.2 } as const;
const filter = { layers: 1, mask: 2, exclude: player };
if (physics.stepIndex !== undefined) {
  const [nearest] = physics.ray(origin, down, 10, filter);
  const swept = physics.sweep(probe, origin, down, 10, filter);
  const inside = physics.overlap(probe, origin, filter);
  const contacts = physics.pairs();
}
```

Directions are normalized. A cast returns the world point and outward normal unless `initialOverlap` is true. Each hit identifies the collider and owning body. The filter tests collider membership against `layers` and its interaction bits against `mask`. Both default to all 16 bits.

Casts sort by distance then full collider id. Overlaps sort by collider id. Set `sensors: true` to include triggers and `exclude` to skip one or more collider or body lifetimes. Check liveness before acting on a hit from a previous commit.

## Character movement

Attach `CharacterController3D` to a kinematic body with one solid capsule. Send movement in `update`. Supply the full desired velocity in metres per second, including vertical movement. Set `jump` to release a platform on takeoff.

```ts
physics.move(player, { x: 3, y: jump ? 5 : verticalSpeed, z: 0 }, jump);
if (dash) physics.displace(player, { x: 0.6, y: 0, z: 0 });
```

The last velocity expires after one step. One-shot displacements add in metres. Placement and teleport retain them until the next movement. The controller clips the combined motion, then applies the supporting point's motion up to the next blocker. New supports start carrying on the following step.

Read `physics.character(player)` after physics for the pending displacement, requested and realized carry, achieved translation, collision normals and grounded state. A support includes its collider, body and local anchor. Slope angles use radians. Skin, step height, minimum landing width and snap use metres.

## Collision geometry

Declare collision shapes once in a pure project module. Both the tools and the game import this module. A render model can change independently of its collision shapes.

```ts
// src/geometry.ts
import { geometryCatalog3D } from "@takten/physics3d";

export const geometry = geometryCatalog3D([
  {
    name: "shore",
    kind: "heightfield",
    rows: 2,
    columns: 1,
    width: 4,
    depth: 6,
    heights: [0, 0.2, 0, 1, 0.5, 0],
  },
  {
    name: "handle",
    kind: "hull",
    vertices: [0, 0, 0, 0.1, 0, 0, 0, 0.1, 0, 0, 0, 0.2],
  },
  {
    name: "ramp",
    kind: "trimesh",
    vertices: [0, 0, 0, 2, 1, 0, 0, 0, 2, 2, 1, 2],
    indices: [0, 2, 1, 1, 2, 3],
  },
]);
```

Use metres and local XYZ triples. A hull needs at least four noncoplanar points and may move. A triangle surface needs zero-based index triples with nonzero area. Triangle surfaces and heightfields require a fixed body.

A heightfield is centred in X and Z. Set `columns` to the number of X cells across `width` and `rows` to the number of Z cells across `depth`. Supply `(columns + 1) * (rows + 1)` Y heights in column-major order. Read sample `(x, z)` at `x * (rows + 1) + z`. In the example, sample `(1, 0)` is 1 metre high.

The catalog copies number arrays or typed arrays into float32 coordinates and uint32 indices. Reading a shape's typed array returns a private copy. Names are unique and sorted by unsigned UTF-8 bytes. In the example, the ECS indices are `handle = 0`, `ramp = 1` and `shore = 2`. Use names in documents. Changing a shape's vertex order, samples or spans changes its fingerprint. Each build target using physics checks its catalog against the authoring catalog before publication.

## Scene and prefab authoring

```ts
// src/authoring.ts
import { physics3dAuthoring } from "@takten/physics3d/authoring";
import { ComponentRegistry } from "@takten/scene";
import { authoring as transforms } from "@takten/transform/authoring";
import { geometry } from "./geometry";

export const registry = new ComponentRegistry({
  names: { physics3d: ["world", "actor"] },
}).use(transforms, physics3dAuthoring(geometry));
```

In the game entry, register the plugin on the builder after `transformPlugin`.

```ts
import { physics3dPlugin } from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { geometry } from "./geometry";

builder.use(physics3dPlugin({ backend: rapierPhysics3d(), geometry }));
```

The presets are `physics3d/dynamic-box`, `physics3d/fixed-box` and `physics3d/character`. Configure up to 16 collision layers in `physics3d`. Write space-separated names in `membership` and `filter`. Each shape's filter must admit a layer of the other shape.

Save this assembly as `door.prefab` in the project root. Prefab references are project-relative.

```json
{
  "root": "mount",
  "entities": {
    "mount": {},
    "frame": { "parent": "mount", "Transform3D": {}, "RigidBody3D": { "type": "fixed" } },
    "panel": {
      "parent": "mount",
      "Transform3D": { "x": 0.5 },
      "RigidBody3D": {},
      "Velocity3D": { "wy": 0.5 },
      "Collider3D": { "hx": 0.5, "hy": 1, "hz": 0.05, "membership": "actor" }
    },
    "trigger": {
      "parent": "panel",
      "Collider3D": { "shape": "hull", "geometry": "handle", "x": 0.4, "sensor": true }
    },
    "hinge": {
      "parent": "mount",
      "Joint3D": { "type": "revolute", "axisY": 1, "bx": -0.5 },
      "JointBodyA3D": { "target": "frame" },
      "JointBodyB3D": { "target": "panel" }
    }
  }
}
```

Each instance resolves its own two joint endpoints. Place the second door by overriding both body positions in the scene.

```json
{
  "entities": {
    "west": { "prefab": "door" },
    "east": {
      "prefab": "door",
      "overrides": {
        "frame": { "Transform3D": { "x": 3 } },
        "panel": { "Transform3D": { "x": 3.5 }, "Collider3D": { "friction": 0.75 } }
      }
    }
  }
}
```

The grouping entity `mount` has no transform, so the panel is a spatial root. The trigger uses the nearest body, `panel`. Put any scaled door model on another child of the panel.

Use `Velocity3D` to set initial linear velocity in m/s and angular velocity in rad/s. The `sleeping` flag is system-owned and excluded from scene fields and prefab overrides. To animate the panel's pose on a timeline, set its body type to `kinematic`.

## Joints

Relate the joint entity to two bodies with `JointBodyA3D` and `JointBodyB3D`. Anchors are local. Fixed joints preserve both frames, spherical joints hold the anchors together, and hinges and sliders use a nonzero axis. Deleting an endpoint removes the joint.

On the door hinge above, set `motor: true`, `targetPosition: 1.2`, `stiffness: 140`, `damping: 24` and `maxForce: 2500` on `Joint3D`. To close it, set `world.setField(hinge, Joint3D, "targetPosition", 0)` before physics. Revolute targets use radians and radians per second, with torque capped in N·m. Prismatic targets use metres and metres per second, with force capped in N. Use `targetVelocity` with damping for a speed drive and `limited`, `min` and `max` to bound travel.
