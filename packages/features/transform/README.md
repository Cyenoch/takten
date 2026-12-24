# `@takten/transform`

Where entities are, parents and children, and copying a transform to another entity.

```ts
const tank = world.spawn();
addTransform(world, tank, { x: 100, y: 50 });
const turret = world.spawn();
addTransform(world, turret, { y: -10 });
world.relate(turret, ChildOf, tank);

// The marker stays on the turret's tip without being its child: it outlives the tank and never turns.
world.add(tip, CopyTransform, { target: marker, rotation: false, scale: false });
```

- Systems write `Transform2D`, which is relative to the parent. `GlobalTransform2D` follows in `last`, and `PrevGlobalTransform2D` keeps the step before, so that drawing can interpolate.
- Whoever shows, follows or lights an entity asks `DrawnTransforms` where it is drawn: between the two steps, plus an offset if `DrawnOffsets` has one for it or for anything above it. `between` is for loops over a query, `at` and `positionAt` are for lookups. Simulation code never asks it.
- `DrawnOffsets` is for presentation that moves a picture without touching the simulation, like the smoothing of `@takten/net`. It is not in the Arena. It has one owner, who also takes the offsets away again: with `smoothCorrectionsPlugin` that plugin.
- `CopyTransform` is on the source and writes `Transform2D` of its target, in `last` after everything that moves entities. Copies of copies arrive in the same step. A circle of copies is an error.
- `Inherit2D` lets a child ignore the position, rotation or scale of what is above it, e.g. a health bar that stays level above a turning tank: `world.add(bar, Inherit2D, { rotation: false })`. Its `Transform2D` is then relative to the world in that respect, or to `within`, an entity above it that it follows in everything. Without `scale` it also loses the skew. Without `rotation` it is still mirrored with its parent, unless `scale` is off too.
- Physics computes its own frames and does not know `Inherit2D`: keep bodies and colliders off such entities and what is below them.

## Spatial transforms

Use `builder.use(transform3D())` for simulation, including a headless server. A game using `graphics3D()` gets this registration automatically. For visual entities only, use `transform3D({ storage: "presentation" })` with `presentationEntities` or the editor preview. The existing 2D `ChildOf` hierarchy is shared. A transform-free parent passes the nearest transformed ancestor through. Each chain uses one dimension.

```ts
import {
  addTransform3D,
  refreshTransform3D,
  reparent3D,
  sampleTransform3D,
  Transform3D,
} from "@takten/transform";

const platform = world.spawn();
const actor = world.spawn();
addTransform3D(world, platform, { x: 8 });
addTransform3D(world, actor, { y: 1 });
reparent3D(world, actor, platform, false);

// Teleport the whole branch.
world.set(platform, Transform3D, { z: -10 });
refreshTransform3D(world, platform);

// In a frame callback, use the frame's interpolation alpha.
const displayed = sampleTransform3D(world, actor, alpha);
```

- `addTransform3D(world, entity, init?: Partial<Pose3D>)` creates the local, previous and global components. Positions default to zero, rotation to the identity quaternion and scales to one. Supply all four quaternion fields together for a rotation. A zero quaternion is invalid.
- Mark a normally stationary placement with `"StaticTransform3D": {}` next to its local transform in a scene, or use `world.addTag(entity, StaticTransform3D)`. All local columns are checked, including tagged rows. A raw edit moves that branch in the same pass. `transformStats3D(world)` reports the last boundary's tested and recomposed rows, inherited updates, discontinuity resets and tagged local edits. The two presentation passes share the same cache.
- Systems write `Transform3D`. The first phase saves the local pose in `PrevTransform3D`. The last phase propagates the full `GlobalTransform3D` affine matrix with parents first, retaining shear. Deleting a parent cascades through the branch.
- Use `currentTransform3D(world, entity): Affine3D` when a system needs this step's pose before propagation. It composes the current local transforms along the ancestor chain, skipping organizational nodes. Physics and graphics can both request `transform3D()` on one builder. Presentation graphics can coexist with simulation transforms.
- `reparent3D(world, entity, parent, keepGlobal)` uses `NULL_ENTITY` to detach. A bare ID addresses the given World. IDs can have the same numeric value in two Worlds, so pass `{ world: parentWorld, entity: parentId }` when the source World can vary. With `keepGlobal` the entity needs a local transform. The operation checks `inverse(newParent) × oldGlobal` against the [TRS tolerances](../../math/README.md#spatial-math) before changing the hierarchy or history.
- `refreshTransform3D(world, entity)` snaps the branch after a discontinuous edit. Creation and reparenting do this automatically. `sampleTransform3D(world, entity, alpha): Affine3D` interpolates local poses before composition. A restore displays the restored step immediately and the next step starts interpolation there. The presentation World updates before views and again before drawing, always using current poses.

Run `bun packages/features/transform/testing/hostParity.ts` from the repository root to compare Bun JIT, a Bun AOT executable and headless Chrome. The probe compares 128 step hashes and interpolated samples, restores the midpoint snapshot byte for byte and replays the final 64 steps.
