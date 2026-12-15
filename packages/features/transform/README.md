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
