# `@takten/physics2d`

2D physics contract: components, joints, areas, events, spatial queries and a character controller. `@takten/physics2d-box2d` is the default backend; `@takten/physics2d-rapier` and, until it is removed, `@takten/physics2d-builtin` can take its place.

```ts
const app =
  yield *
  buildApp(
    createApp({ rollback: true })
      .use(transformPlugin)
      .use(physics2dPlugin({ backend: box2dPhysics2d(), settings: { gravityY: 980 } })),
  );
const { world } = app;

const floor = world.spawn();
addTransform(world, floor, { x: 0, y: 200 });
world.add(floor, Collider2D, box(300, 10)); // no RigidBody2D: static

const crate = world.spawn();
addTransform(world, crate, { x: 0, y: 0 });
world.add(crate, Collider2D, { ...box(16, 16), friction: 0.6, restitution: 0.2 });
world.add(crate, RigidBody2D); // dynamic
world.add(crate, Velocity2D);

// Presentation. A system after the `physics` phase uses `world.events.peek(ContactBegin2D, ...)` instead.
app.onceEvent(
  ContactBegin2D,
  (ev) => `${ev.a} ${ev.b}`, // what counts as the same contact when a rollback runs the step again
  (ev) => console.log(ev.a, ev.b, ev.x, ev.y),
);

const ground = app.get(Physics2D).raycast(0, 100, 0, 400);

// The crate hangs on a rope that tears above this force.
const rope = addJoint(world, crate, null, {
  kind: JointKind.Distance,
  x: 0,
  y: 0,
  endX: 0,
  endY: -80,
  limited: true,
  upper: 80,
  breakForce: 5e6,
});
```

Units are world units (pixels), seconds and radians, y down.

## Bodies and shapes

- A collider belongs to the nearest `RigidBody2D`, on its own entity or a `ChildOf` ancestor. So a body gets several shapes from child entities: `attachColliders(world, body, [circle(8), box(4, 20)])`. Events and hits name the collider and its body.
- For a moving platform, choose direct placement, prescribed velocity or a simulation target as described below.
- A body below another body moves on its own, not with its parent. A scale moves child shapes, it never changes their size. Do not turn a child below a parent whose `scaleX` and `scaleY` differ: physics has no skew, so its shapes are not where it is drawn.
- `Inherit2D` works on a body and on everything above it. Between a body and its colliders or joints it is an error: their place in the body is fixed.
- Level geometry: `chain(points, { closed })` makes lines that are solid on the right-hand side of the direction of travel, which is how `gridOutlines` from `@takten/math` winds them. Bodies and characters do not catch on their joints. `segment` is solid from both sides. Chains are for static and kinematic bodies.
- Concave shapes: `convexPieces(outline, holes)` cuts them into convex polygons for `attachColliders`.
- `SurfaceVelocity2D` on a collider makes it a conveyor belt.

## Moving platforms

Choose one owner for a kinematic deck.

| Owner                                      | What happens on the next step                                                                                                     |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| Write the unbound deck's `Transform2D`     | Places it immediately. A grounded controller corrects for the shift. A resting crate sees zero surface speed.                     |
| Write the unbound deck's `Velocity2D`      | Physics integrates the velocity. Friction can move a crate and a controller predicts the motion at its feet.                      |
| Bind `KinematicDrive2D` on Box2D or Rapier | The binding owns both fields. Each fixed step converts a separate driver's target to velocity for the same controller and solver. |

Enable pose targets with `physics2dPlugin({ backend, drives: {} })`. This reserves space for 128 drives by default. Set `capacity.drives` to size the pool. Omit `drives` to skip the pool and sampling system.

Give the deck a root-level `Transform2D`, a kinematic `RigidBody2D`, a zero `Velocity2D` and a collider. Keep the deck, driver and driver ancestors at unit scale. A driver and its ancestors must be free of rigid bodies. The editor and runtime reject `CopyTransform` chains that feed the deck's motion back into its driver or an ancestor of the driver.

```ts
const driver = world.spawn();
addTransform(world, driver, { x: -120, y: -64 });
world.add(deck, KinematicDrive2D, { driver }); // First step places the deck.

// In a later update, request the next pose.
world.set(driver, Transform2D, { x: -119 });
```

For a path or clip, install the corresponding plugin and pass its sampler in
`physics2dPlugin({ backend, drives: { path: pathDrive2D, clip: clipDrive2D } })`.
Use `DriveSource2D.Path` with `PathFollow` from `@takten/path`, or `DriveSource2D.Clip` with `AnimationPlayer` and `RootMotion2D` from `@takten/animation`. Import `clipDrive2D` from `@takten/animation/physics`. The driver's world pose establishes the clip origin. Later steps turn the extracted root delta by the last solved orientation. Put visual tracks on separate parts.

The fixed order is `update` → `kinematicDrive` → `characterMotion` → `physics`. Call `moveAndSlide` once in `characterMotion` for a low-level rider. A waiting path or frozen clip contributes zero velocity. The shortest turn uses −π for a half turn. Box2D rejects travel over 400 metres per second or π/4 radians per step.

Set `place: true` on the binding to teleport on the next sample. First binding, reassignment and an open path wrap also place the deck and clear old support and interpolation. Closed seams stay continuous. After a physics pause, absolute targets resume by placement and clips use only the current delta. Losing a driver or removing the binding clears its velocity. Reusing an entity slot requires an explicit assignment of the new ID.

Inspect `phase`, `sampleStep` and `targetX/Y/Rotation` against `solvedStep` and `solvedX/Y/Rotation` after physics. The [shuttle example](../../../examples/shuttle/README.md) runs both sources together.

## Static ground

Level geometry without an entity per shape. An owner, for example a tile layer, has chunks of shapes; a source says what is in a chunk. The backend has to support it: `@takten/physics2d-box2d` and `@takten/physics2d-rapier` do, the builtin does not.

```ts
// In a `startup`, in the same order on all machines.
const chunks = app.get(StaticGround2D).addSource({
  // Follows from the state of the simulation alone: physics asks again after a restore.
  shapesOf: (layer, cx, cy) => [
    { ...box(256, 8), offsetX: cx * 512 + 256, offsetY: cy * 512, tag: 1 },
  ],
});
// In a system before `physics`. Again when the shapes of the chunk changed.
chunks.put(layer, 0, 0);
```

Hits, events and characters name the owner. `CastHit2D.part` says which shape it was, `tagA`, `sensorTag`, `groundTag` and so on only its `tag`. What has to push bodies, or hangs below one, needs colliders on entities. A `oneWay` shape is solid from above; `upX` and `upY` choose another side, which turns with the owner.

The rules, each with the test that guards it. They are in `src/testing/ground.ts`, so every backend with static ground runs them.

1. **Only loaded chunks exist.** Which ones are loaded is state, so it has to follow from the simulation and never from a camera. Load every chunk that a body can meet in the next step: `physics.sweptBounds(body)` is where that is.
   Test: "a fast body is stopped by a wall two chunks away if the chunks on its way are loaded".
2. **The shapes of a chunk follow from the state alone.** Physics asks the source again after a restore, and may at any time.
   Test: "an edit that a snapshot holds before the physics step is seen by whoever restores it".
3. **`shapesOf` only answers.** It cannot change static ground, ask which chunks are loaded, or ask physics for anything: what it says must not depend on what this machine loaded before.
   Test: "shapesOf cannot change the ground or ask about it, and the next try goes on".
4. **Say when shapes changed,** with another `put`. Queries see a `put`, a `remove` and a moved owner at once, bodies in the next step.
   Test: "a cache that follows the changes always has what a machine sees that was just restored".
5. **A chunk belongs to one source** until that removes it.
   Test: "a chunk belongs to one source until that removes it".
6. **An owner has a `Transform2D`, and no `RigidBody2D` on it or above it.**
   Test: "an owner without a place is refused, and one that moves with a body".
7. **An owner has no `Collider2D` of its own.** Put that on a child entity.
   Test: "an owner with a Collider2D of its own is refused, one on a child is not".
8. **Chunks follow their owner** when it moves, and go with it.
   Test: "the ground follows its owner, carries on under what rests on it, and goes with it".
9. **At most `maxGroundChunks` are loaded at once,** an option of `physics2dPlugin`. In a step that moves a window, remove first, then put.
   Test: "a window of maxGroundChunks chunks can move, and one more is refused".
10. **A chunk has at most 65,535 shapes,** and each edge of a chain counts as one. A shape that is impossible is refused with owner, chunk and index. What is too small depends on the backend.
    Test: "a chunk can have thousands of shapes, and an impossible one is named".
11. **All shapes of an owner with the same tag are one collider.** A body that rolls over them has one `ContactBegin2D`, also across chunks.
    Tests: "a body on the ground has one contact per tag, also when chunks and shapes under it come and go", "sensors in the ground and sensors that meet it report each tag once", "queries tell which shape it was, with one hit per tag".
12. **Nothing catches on the seams** between shapes or chunks, and nothing gets in where they meet in a corner.
    Tests: "what slides over the ground does not catch where shapes and chunks meet", "what lands where two one-way shapes meet is not pushed aside", "a ball that meets a corner of the ground head-on does not get into it".
13. **`version` and `changesSince` are for caches** of what `eachOutline` gives, like a navigation mesh. They always match it, also before the next step and after a restore. They count what this App saw and differ between machines, so nothing in the simulation may depend on them.
    Tests: the one of rule 4, and "a change covers the ground from before and after, and the same ground again is none".

## Sleeping

A group of bodies that touch or are joined sleeps after `Physics2DSettings.sleepTime` at rest. It wakes as a whole when one of them is hit, pushed, moved or changed, or when what carries it moves, changes or is gone. `RigidBody2D.canSleep` keeps a group awake.

## Joints

A joint is an entity with `Joint2D`, made by `addJoint`. Kinds: distance (rod, rope, spring), revolute (pin), prismatic (slider), weld, groove (pin in a slot, or a sprung wheel). All have the options that fit them: spring, limits, motor, collision between the two bodies, breaking with `JointBreak2D`. Keep anchors on or near the bodies: with anchors many times farther away than the bodies are wide, a row of joints can gain speed on its own.

## Areas

`Area2D` on a sensor collider changes gravity (a direction or a point) and damping of the bodies inside, by priority and `AreaMode`. Physics does not move characters: add `gravityOn(app, entity)` to their velocity.

## Characters

Kinematic `RigidBody2D`, `Velocity2D` left at 0, `CharacterController2D`. Set its `vx`, `vy` and call `moveAndSlide(app, entity)` each step before `physics`. The character moves along with the ground it stands on, whether that is moved by its velocity or its transform, and takes its velocity along as `platformLeave` says. With `pushForce` it pushes dynamic bodies; it has to exceed their friction with the floor.

For 2.5D top-down views, `moveAndSlide(app, entity, { yRatio })` squashes a circle collider along world `y` into an exact foot ellipse (`footEllipse(radius, yRatio)`, shifted by `footOffset(radius, yRatio)` so the bottom edge stays at `y + radius`). Crowds that only slide against walls and static ground without rigid-body state call `physics.slide(shape, x, y, dx, dy, filter)` inside `physics.batch(() => ...)`.

### Optional motor

Set `motors: true` on `physics2dPlugin` and add `CharacterMotor2D` alongside the controller. Each attachment and claim gets a fresh generation from the World's rollback state. The default owner is 1. In update, submit once while your system owns the motor.

```ts
const { owner, generation } = world.get(actor, CharacterMotor2D);
if (owner === CharacterMotor2D.schema.owner.defaultValue) {
  driveMotor2D(world, actor, generation, { x: 120, y: 0, jump: held });
}
```

For an action that finishes later, keep the generation returned by `claimMotor2D(world, actor, owner)` with that action. Use it for both drive and release. Both return false for revoked generations and removed motors.

Add independent travel with `displaceMotor2D(world, actor, { x: 4, y: 0 })`. The motor calls the slide solver in `characterMotion`. Each entity can slide once per step. The internal `CharacterSlide2D` component records the step and writer in the snapshot. Restoring after a direct `moveAndSlide` or replacing the controller still rejects a second solve that step. Destroying the entity releases its record. Keep `Velocity2D.vx` and `vy` at zero through physics integration, including while the motor is frozen.

On resume, the rider sweeps the accumulated platform displacement as carry. Takeoff inherits the current support point and belt velocities according to `platformLeave`. A transform change contributes velocity only between consecutive solves.

Distances use project units, speeds use units/s and acceleration uses units/s². Zero acceleration or braking gives immediate response. A zero up vector accepts both axes and ignores gravity. Otherwise the motor projects steering onto the tangent and gravity from `gravityOn` onto the up axis. The controller’s `platformLeave` policy determines how much platform velocity the character inherits. Its tangential part persists independently of steering until a blocking wall or landing. A press starts at age zero and remains eligible through `bufferSteps`. Consume the input press on handoff, or set the motor buffer to zero when the input reader already buffers it. The first unsupported decision is grace step one. Paused and frozen steps preserve the window. Drop-through clears it. Positive `releaseSpeed` caps a released jump. For overhead lips set `cornerLimit`, `cornerIncrement` and `cornerAttempts` (up to 64 distances). Both legs of each candidate sweep must clear.

Read the controller for support and contact flags. The motor reports requested and achieved travel, requested carry, actual carry including the measured belt share, and separate recovery and corner correction. `relativeVx` and `relativeVy` subtract actual carry and correction from achieved travel before dividing by the fixed interval. `gait` is the magnitude along the walking plane. Each result belongs to `step` and restores with the controller.

## Queries

- `RayCast2D` and `ShapeCast2D` are updated right after physics in every step, in one batch. There is room for 64 ray casts, 32 shape casts and 64 characters; `capacity` of `physics2dPlugin` makes more, and a full one names it.
- `Physics2D` has the same and more as calls (`overlaps`, `overlap*`, `castShape*`, `penetrations`, `slide`), all of which also accept axis-aligned `ellipse(rx, ry)` and `footEllipse(radius, yRatio)`. Each call first compares all colliders with what the index was built from, because the ECS does not record writes to component columns. Wrap many calls in `physics.batch(() => ...)` to do that once.
- `CircleIndex2D` indexes thousands of dynamic circles without `Collider2D` components (`set`, `remove`, `clear`, `overlapCircle`, `overlapAabb`, `overlapSegment`, `nearest`, `forEachPair`), reusing the broadphase hash grid and reporting entities and pairs in ascending `entitySlot` order regardless of insertion or update order.

A new backend calls `runPhysics2dContractTests(makeBackend)` from `@takten/physics2d/testing` in its tests.

## Scenes

`@takten/physics2d/authoring` describes the components to the editor and has presets for bodies, characters, platforms, belts, sensors, areas and casts. Layers and masks are names from the list `physics`, which the project gives its registry, at most 32:

```ts
const registry = new ComponentRegistry({ names: { physics: ["world", "player", "enemy"] } }).use(
  physics2d,
);
// "Collider2D": { "halfWidth": 8, "halfHeight": 8, "layer": "enemy", "mask": "world player" }
```

Clips may animate the same fields, for example `Collider2D.isSensor`. Animation runs after physics, so a change counts from the next step.

A joint is an entity of its own, and needs `JointA`. Without `JointB` it holds on to the world. Anchors, `axis`, `restAngle` and the `length` of a distance joint are written relative to the bodies, as the component stores them:

```ts
// "hinge": { "Joint2D": { "kind": "revolute", "anchorAX": 10 }, "JointA": { "target": "door" }, "JointB": { "target": "frame" } }
```
