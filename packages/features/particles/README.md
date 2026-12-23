# `@takten/particles`

Particles for the eye (`ParticleEmitter`), and particles gameplay depends on (`SimParticles`). Both play the same effects.

Author recipes as **TypeScript data** with `defineEffect` and `extendEffect`, share palettes/curves/burst templates as plain TS constants, and register them synchronously with `particlesPlugin({ effects })` or `effects.register(...)` — no `.particle.json` files or `DataFiles` platform boilerplate required:

```ts
import {
  defineEffect,
  extendEffect,
  ParticleEmitter,
  Particles,
  particlesPlugin,
} from "@takten/particles";

const FIRE_COLORS = [
  { t: 0, color: "#ffffff" },
  { t: 0.4, color: "#ffaa22" },
  { t: 1, color: "#ff440000" },
] as const;

const ICE_COLORS = [
  { t: 0, color: "#ffffff" },
  { t: 1, color: "#33bbff00" },
] as const;

const FADE_OUT = [
  { t: 0, v: 1 },
  { t: 1, v: 0 },
] as const;

export const hitSparks = defineEffect("combat/hit-sparks", {
  max: 64,
  lifetime: [0.3, 0.6],
  loop: false,
  bursts: [{ at: 0, count: 40 }],
  spread: Math.PI,
  speed: [80, 240],
  damping: 200,
  gravity: [0, 300],
  faceVelocity: true,
  scale: { min: 1, curve: FADE_OUT },
  color: FIRE_COLORS,
  textures: ["spark.png"],
  blend: "add",
});

export const iceSparks = extendEffect("combat/ice-sparks", hitSparks, {
  color: ICE_COLORS,
  gravity: [0, 120],
});

const app =
  yield *
  buildApp(
    createApp()
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(pixiRender())
      .use(particlesPlugin({ effects: [hitSparks, iceSparks] }))
      .use(pixiParticles()),
  );

const { effects } = app.get(Particles);
const sparksHandle = effects.handle("combat/hit-sparks");
const iceHandle = effects.register(iceSparks);
world.add(hit, ParticleEmitter, { effect: sparksHandle });
```

- `defineEffect(config)` and `defineEffect(name, config)` validate all fields eagerly (rejecting `NaN`, `Infinity`, negative counts, invalid `[min, max]` ranges, and unknown keys with field-path diagnostics) and return a deeply frozen recipe carrying a frozen `source` config snapshot (`effect.source`) and optional `effect.name`.
- `extendEffect(base, ...overrides)` and `extendEffect(name, base, ...overrides)` derive variants without mutating `base` or overrides. Nested sections (`lift`, `turbulence`, `collision`, `outline`, `trail`, `onDeath`) merge cleanly; setting an optional field to `undefined` removes it.
- Register recipes at startup via `particlesPlugin({ effects: [namedA, namedB] })` or `particlesPlugin({ effects: { keyA: defA } })`. The plugin validates and installs each recipe synchronously before step 0. It requests textures and death children only when you select the recipe with `effects.handle(name)`, `effects.file(name)` or `effects.register(...)`. Use `effects.handle(name)` for named recipes so the asset registry records the dependencies. The general `assets.byPath` lookup alone skips this step.
- For a recipe in an optional subpackage, load that package before selecting the recipe. In an Effect generator, run `yield* platform.loadSubpackage("optional")`, then `const handle = effects.handle("bonus")` and `yield* assets.whenLoaded([handle])`. The wait includes nested child textures. Calling `assets.whenLoaded()` at startup waits only for dependencies already requested.
- To add a recipe during play, use `effects.register(recipe)`, `effects.register(name, def)` or `effects.inline(def)`. These return a handle and request its dependencies immediately.

Play a non-looping effect directly with `app.get(Particles).burst(handle, options)`. Use `countScale`, `speedScale`, `spreadScale`, `spread`, and `sizeScale` to reuse a recipe at different intensities. `rotation` turns its launch direction. Capacity and the presentation budget still apply. Bursts run in real time by default. Set `clock: "scaled"` to follow `App.time`.

- **`spread` is a half-angle in radians** (largest deviation to either side of `direction`): `0` emits along `direction`, `Math.PI / 2` covers a 180° semicircle, and `Math.PI` covers all 360°. On `Particles.burst(handle, options)`, `spread` overrides the recipe's `spread` half-angle directly and composes with `spreadScale` (default 1).
- `effects.get(handle)` returns `undefined` while an effect is loading or after a failure (intended for optional editor/UI inspection). Call `effects.require(handle)` when an effect must be ready: it throws with the asset path, handle ID, and load status if missing or failed. `Particles.burst`, `emitEffect`, and `SimParticles` also throw with the asset path and handle ID when given an unloaded effect.

- `velocityScaleX` and `velocityScaleY` multiply the corresponding launch velocity components and default to 1. They compose with `speedScale`. World-space effects apply them after placement rotation. Local effects use the emitter's axes. Set `velocityScaleY: 0` to cancel ground-plane Y launch without changing `lift`.
- An effect can author `lift: { speed, gravity, bounce }`, `velocityScaleY`, and `zIndex` for `Particles.burst`, `emitEffect`, and `ParticleEmitter`. Lift `speed` is a positive launch speed or `[min, max]` range, `gravity` is downward acceleration, and `bounce` is the fraction of vertical speed retained on landing (default 0). A `Particles.burst` call can override each lift field and attach `lift: { onGroundContact }` to report the first landing while using the authored motion. A burst or cue can override the recipe's `zIndex`. A `ParticleEmitter` adds its component `zIndex` to the recipe's value. Higher `zIndex` draws on top within the layer. Recipes with these settings require one of these three playback paths.
- `damping` defaults to linear loss in units per second squared. Set `dampingMode: "exponential"` to use a decay constant in inverse seconds. For example, `damping: 2` retains about 37% of the speed after half a second without other forces. Damping can also use a range or lifetime curve.
- TS recipes written with `defineEffect` / `extendEffect` share the same parameter schema as legacy `.particle.json` files. Unknown fields and invalid values fail eagerly with field-path diagnostics.
- A number can be fixed (`80`), random per particle (`[80, 240]`), or either one times a curve over the particle's life (`{ min, max, curve }`).
- All frames in `textures` must be regions of one image. It loads with the effect: `assets.whenLoaded([effect])` waits for it.
- TS-defined effects can also use `textureHandle` for a single runtime texture such as a canvas texture. Keep that texture alive while the effect draws it.
- `scaleX` and `scaleY` multiply `scale`, each with its own curve.
- `velocityStretch` multiplies the long axis by `1 + speed * velocityStretch` and aligns it with the current velocity. `outline: { width, color }` draws ink around the particle's silhouette, with width in particle units and a hex color.
- `turbulence: { strength, size, drift }` carries particles around whirls `size` apart, at most `strength` fast. Particles near each other go the same way. `drift` moves the whirls; without it everything from one place takes the same path.
- `attractors: [{ x, y, strength, radius }]` pull towards points in the emitter's units, less with the distance; a negative `strength` pushes.
- `trail: { seconds, width, widthCurve, color }` draws a ribbon behind every particle, showing where it was in the last `seconds`. It runs out after its particle ended. `SimParticles` have no trails.
- The shape `{ kind: "points", points, normals }` emits from a list of points. With `outward`, particles leave along the normals.
- TS-as-Data recipes pass `Curve` and `ColorStop[]` constants directly in code. Legacy `.particle.json` files (loaded via `particlesPlugin({ platform })` and `effects.file(...)`, or authored with `particleKind` in `@takten/particles/authoring`) can reference `.curve.json` / `.gradient.json` files.

|                           | `ParticleEmitter`                             | `SimParticles`                          |
| ------------------------- | --------------------------------------------- | --------------------------------------- |
| Moves with                | The display                                   | The simulation step                     |
| State                     | Outside the World, costs nothing in snapshots | In the World: replays and rolls back    |
| Randomness                | Not the World's                               | `world.rng`                             |
| Most particles            | `max` of the effect                           | 64 each                                 |
| `onDeath`, `fps`, `trail` | Yes                                           | No                                      |
| When it is removed        | The living particles finish                   | They are gone                           |
| Read by gameplay          | Never                                         | `eachSimParticle(world, entity, visit)` |

**The effect of a `SimParticles` must be loaded before the simulation uses it.** `effects.register(...)`, `effects.inline(...)`, and recipes in `particlesPlugin({ effects })` are ready at step 0, and so are `.particle.json` files named by a scene.

**Legacy `.particle.json` files** played only from code load before step 0 when named by literal path (e.g. `"hit.particle.json"`) and `takten audit` discovers them; dynamic paths or subpackage files require `await assets.whenLoaded([handle])` first. `emitEffect` and `Particles.burst` with an unloaded effect throw with both the asset path and handle ID. In headless tests loading `.particle.json` files without a project bundle, pass `createDiskDataFilesPlatform(assetsDir)` from `@takten/platform/testing` as `particlesPlugin({ platform })`.

## Walls

`collision: { planes, walls, layers, bounce, friction, kill }`. `planes` are straight walls of the effect itself. With `walls: true` particles in `world` space also hit the walls of the world, limited to the collision `layers`:

- `SimParticles` cast against the colliders of `physics2dPlugin` every step, so a fast one does not pass a thin wall, and replays hit the same.
- The presentation hits what `particlesPlugin({ walls })` gives, e.g. `tileParticleWalls` of `@takten/tilemap`. It only reads and never touches the physics, so it costs the simulation nothing.

## One-off effects

A hit spark needs no entity. Emit it from a system, like `emitSound`:

```ts
emitEffect(world, sparks, { x, y, rotation: away, key: target });
```

- It is shown through `app.onceEvent`: a rollback that runs the step again does not play it twice.
- `key` tells two effects apart, usually the entity that was hit. It must exist before the hit; leave out entities spawned in that step and positions. Two effects with one key in one step both play.
- An effect shown late starts as far into its life as it is late. After a correction it is a little shorter; after a jump in a replay, what has ended shows nothing.
- A hit that was predicted and then corrected away plays to its end.
- The effect must not loop and must be loaded; anything else is an error.

## Sampling simultaneous bursts

Use `control` when a timeline owns the clock and lifetime of several copies of one non-looping effect. Load the effect and its dependencies first. Supply positions in world units, rotations in radians and an independent seed per copy. The group captures its inputs, including the loaded death children.

```ts
const sparks = app.get(Particles).control(sparksHandle, [
  { x: 12, y: 0, rotation: 0, seed: 7 },
  { x: -12, y: 0, rotation: Math.PI, seed: 8 },
]);
sparks.sample(0);
```

For a delayed start, call `const start = particles.prepareControl(handle)` when validating the timeline. It captures the loaded recipe and its complete death chain. Each later `start(copies)` creates an independent group from that generation, even after `replaceEffect`. Cancelling a group leaves the factory available for a rewind.

Call `sparks.sample(localSeconds, visible)` before the particle pass. The last request wins. The pass emits at zero once and advances to the last completed 60 Hz tick. It holds there until another request. Sampling an earlier tick rebuilds from the captured seeds under the current budget. A group can rewind even after its last trail expires. The caller supplies absolute nonnegative seconds, so each copy's `clock` has no effect.

When a preview crosses several layer boundaries in one frame, sample the active groups at each boundary and call `particles.flushControls()` before moving on. This advances queued samples together and updates their costs immediately. Ordinary bursts, emitter clocks and view collection wait for the regular particle pass.

Visibility defaults to true. Pass `false` to hide the particles, trails and children while preserving their motion and budget. Controlled playback is silent, including `lift.onGroundContact`. Use collision planes for repeatable contact. Scene-dependent `collision.walls` requires history outside the effect and is rejected.

The most recent birth at each priority and count scale determines `admitted` and `dropped`. A delayed burst uses the slots available when it fires. Simultaneous copies with equal cost share those slots evenly around the ring. When six of twelve fit, slots 0, 2, 4, 6, 8 and 10 play. The limiting `reason` is `"priority"` when the priority ceiling blocks another copy or `"capacity"` when the tier or recipe lacks room. Full admission clears the reason. The live `particles` count includes children.

Call `sparks.cancel()` when the timeline leaves the interval. Repeated cancellation is safe. Global `Particles.clear()`, a recording jump and app shutdown also set `cancelled` and release the group. A cancelled handle ignores further samples.

Use `particles.onClear(listener)` to cancel pending timeline entries, including those whose first burst has yet to start. The listener runs synchronously after every global clear, even if the particle list was empty. A single-emitter clear affects only that emitter. Call the returned function to unsubscribe.

## Budget

`particlesPlugin({ budget })` limits the particles alive at once, by `render.quality`: 600, 1200 and 2500 by default.

- Each effect has a `priority`: `impact`, `secondary` (default) or `ambient`; `emitEffect` can override it. `ambient` fills at most 60% of the budget and `secondary` 85%, so impacts always find room.
- Living particles are never removed: what does not fit is not emitted. A `secondary` or `ambient` one-off effect that does not fit is left out whole.
- Only the presentation counts. `SimParticles` are never left out, so the simulation is the same on every tier.
