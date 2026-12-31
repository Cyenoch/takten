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

## Planar materials

Attach a [Material](../../render/README.md#materials-and-shaders) component to a `ParticleEmitter` to shade all its quads with the entity’s uniforms. For independent burst and trail bindings, prepare a material once and pass it to `burst` or each copy in `control`. This example uses the [energy shader fixture](../../backends/render-pixi/pixels/fixtures/encounter/assets/shaders/energy.shader.wgsl) and a recipe with a trail.

```ts
import { particleMaterial, Particles } from "@takten/particles";
import { ENERGY_SHADER } from "@project/shaders.gen";

const map = assets.texture("flow.png");
const material = particleMaterial(assets, ENERGY_SHADER, {
  map,
  uniforms: { intensity: 1, progress: "progress", flow: 0.35 },
});
const trailMaterial = particleMaterial(assets, ENERGY_SHADER, {
  map,
  uniforms: { intensity: 0.6, progress: 0, flow: 0.15 },
});
app.get(Particles).burst(sparksHandle, { x: 12, y: 8, material, trailMaterial });
```

Load the shader and texture with the rest of the assets before sampling. Supply all uniforms. A scalar can read `"age"` or `"lifetime"` in seconds, or `"progress"` for age divided by lifetime. The burst’s local clock drives `uTime`, so a held or rewound copy keeps the corresponding phase. Trails retain their vertex color and fade after a particle expires. Supply fixed uniforms for `trailMaterial` because the particle row may have been reused. Its U coordinate measures distance from the head in widths and V runs across the strip. Use `map(fract(uv))` to repeat within an atlas region.

Adjacent quads can share a draw across different colors, clocks and uniform values. Changing the shader, map, image page or blend splits the run. Intervening sprites keep their draw order. The sprite renderer batches up to 64 uniform floats per instance and uses an individual mesh for larger layouts.

Run `bun packages/backends/render-pixi/pixels/run.ts particles-` and repeat with `--webgpu` to check atlas sampling, overlapping draws, target feedback, the detached strip and 2,000 live particles on high quality.

## Spatial recipes

Install `transform3D()` or `graphics3D()` first to select simulation or presentation storage. Register a named recipe with `particlesPlugin({ spatial: spatialParticles({ embers }) })`. Import `spatialParticles` from `@takten/particles/spatial`. See [Afterglow](../../../examples/afterglow/src/recipes.ts) for a complete example. Request the output images and rigid models through Assets and await loading before playback.

```ts
const particles = app.get(Particles);
const handle = particles.effect3D("embers");
const play = particles.burst3D(handle, { x: 0, y: 1, z: 0 }, 17, { clock: "scaled" });
// Read play.rows and play.cost after the frame. The owner may cancel twice.
play.cancel();
```

Attach `ParticleEmitter3D` and `Transform3D` to the same entity. Set `effect` to the handle. `active` and `rateScale` control new rate births. Existing rows finish while emission is off. A local emitter follows its displayed pose. World particles leave the anchor at birth. A scaled clock follows game time, while a real clock advances during holds. The burst seed belongs to the caller. A continuous source combines the recipe seed, entity identity and bound seed. The program derives each sample from its emitter ID and birth ordinal without touching gameplay randomness.

Use metres for positions, radii, widths and size, seconds for lifetime, metres per second for launch speed, radians for cone half-angle, and metres per second squared for gravity. Drag decays velocity exponentially per second. Size and opacity interpolate linearly over strictly increasing normalized ages. Use `origin` for a beam ending at the birth position or for a ribbon extending toward that point at the authored width. Custom vectors require full program stages. Collision planes use a unit normal and a signed distance from the origin. For a query, pass a read-only `ground` contacts source as the second argument to `spatialParticles`. It receives the program tick and requested revision. The sweep receives the segment and the authored radius and layer mask. Missing history uses the explicit alternative plane when available and records `plane:alternative`.

`defineEffect3D(recipe, id, space)` returns a regular particle program. A spatial VFX document can reference the same recipe as `definitions[id] = { kind: "emitter", recipe }` with `source.program.id`. Recipe outputs share rows, with one visibility decision per camera and a single reservation for each live birth. The frame report counts the triangles and contributing sources of each submitted transparent run.

To prepare a dormant registered recipe, include a particle variant in a [preparation set](../../tools/build/README.md#declared-preparation-sets). Its path names the key passed to `spatialParticles`. Match the launch space and projection. The CPU preparation uses a private budget, sample rows and output bindings on the active device. It validates the requested contact source and renders every output without consuming live slots, ticks, seeds or events. The render lease identifies the program revision, execution path, space and outputs. A changed material or device requires a new lease.

## Portable particle programs

Use a program when several outputs share particle state, an emitter moves through a field, or
one particle launches another. Compile the data once and attach independent plays to a scene.
The composition player uses the same entry points. The portable path runs in presentation time
and shares admission with ordinary bursts. Gameplay entities with `SimParticles` take recipe
handles only.

```ts
import { compileParticleProgram, Particles } from "@takten/particles";

const program = compileParticleProgram(
  {
    emitters: [
      {
        id: "embers",
        capacity: 128,
        lifetime: 1.2,
        rate: 80,
        speed: 3,
        shape: { kind: "cone", halfAngle: 0.3 },
        spawn: [{ id: "heat", write: "temperature", value: { op: "random", lane: 0 } }],
        update: [
          { id: "turn", op: "orbit", rate: 3 },
          { id: "drag", op: "drag", rate: 0.4 },
          {
            id: "cool",
            write: "temperature",
            value: { op: "multiply", left: "temperature", right: 0.97 },
          },
        ],
        render: [{ id: "light", write: "intensity", value: "temperature" }],
      },
    ],
  },
  "cast.vfx.json",
);

const particles = app.get(Particles);
const scene = particles.programScene();
const play = scene.play("cast", program, { seed: 17 });
scene.sample(0.25);
particles.flushControls();
const embers = play.view("embers");
const point = embers.worldPosition(0);
const intensity = embers.value("intensity", 0);
scene.cancel();
```

`scene.sample(seconds)` requests an absolute time on a 60 Hz clock. In a game the next particle
frame consumes the request. Use `flushControls()` between timeline boundaries for synchronous
inspection. When mixing clocks, pass the current interval's speed as the third argument to
`scene.sample(seconds, "inclusive", clockRate)` or the compute play's `sample`. Flush at each
speed change so births compete in real-time order. The view is live. Read rows from zero to
`count - 1` and use `value("id", row)` to follow an individual birth through compaction.
Each view reports cumulative `admitted` and
`dropped` counts. Read the same view for each camera. Reading it never advances time.
Attach each play before its optional `start` time. Use `scene.stop()` to suppress new births
and continue sampling forward until the surviving particles expire. Check `play.complete`
for the last live particle and pending bursts or children. At the natural end of a layer,
`play.retire()` releases its resources and leaves published events for the next tick.
`play.cancel()` also withdraws pending events. `scene.cancel()` releases the entire timeline.

### Stages and values

Program `init` and emitter `emitterInit` run once. Their respective `update` and `emitterUpdate`
run at each tick, including tick zero. Read shared values as `system.name` and `emitter.name`.
Use `spawn` to initialize each row, `event` for incoming occurrences, `update` for movement
and attribute changes, and `render` for output bindings. Every stack preserves authored order.
Set `enabled: false` to omit a module. A module's `id` identifies its diagnostics and random
lanes. The seed, copy, cycle, emitter ID and logical birth ordinal select a particle's samples.
Omitted births still advance that ordinal.

Assignments write scalar or `{ x, y, z }` values. Strings read attributes. Expressions support
`add`, `subtract`, `multiply`, `dot`, `cross`, `normalize`, `random` and `curve`. Declare `unit`,
`space` and `targets` on a module when it constrains them. Built-ins include `time`, `dt`, `age`
and `lifetime` in seconds, `position` in meters, `velocity` in meters per second, `angle` in
radians and `spin` in radians per second. The motion stack supports `gravity`, exponential
`drag`, `curl`, `attract`, Y-axis `orbit`, acceleration from a `field` and a spherical `radius`
constraint about the origin. Use an explicit `integrate` before a positional constraint.
Otherwise position and angle integrate at the end of the stack.

### Inputs and emission

`bursts` use absolute seconds, `rate` counts births per second and `distance` counts births per
meter of transform travel. Set `teleport` on a transform sample to break the segment and reset
distance carry. Shapes include a point, a box with half-extents, a sphere surface, a cone
about positive Y, a spline and a posed model. World motion transforms launches at birth.
Local motion follows the current transform. `inheritVelocity` scales the parent's velocity once.

Supply named `ProgramSource` objects through `scene.play` options. Each host source returns
`{ revision, value }` from `sample(localTick, requestedRevision?)`. Return an immutable sample for
that tick or `undefined` when unavailable. The program shares it across all readers and exposes
the chosen revisions through `play.revisions`. Seeking backwards rebuilds from tick zero,
including grid state and channel deliveries. The source revision history retains 601 ticks.
Reconstruction requires the origin and the same external inputs and budget schedule.

| Kind        | Sample value                                                               |
| ----------- | -------------------------------------------------------------------------- |
| `curve`     | Function from scalar input to scalar output                                |
| `transform` | World `Pose3D` with optional `teleport`                                    |
| `path`      | Function from normalized arc distance to a local point                     |
| `mask`      | Function from path fraction and local point to a weight in [0, 1]          |
| `surface`   | Function from three seeded samples to local position and normal            |
| `field`     | Function from a point to acceleration in emitter space                     |
| `contacts`  | Read-only segment query returning collider IDs, fractions and unit normals |

### Event channels and passes

Declare a capacity per channel, for example `channels: { impact: 16 }`. Set
`publish: { contact: "impact" }` on a producer and `listen: ["impact"]` on each consumer.
The first swept contact records the incoming velocity before bounce. Birth, contact, death
and external occurrences reach subscribers in the same scene at the next tick. Time,
producer, emitter, logical particle and ordinal break ties in that order. Each channel keeps
the ordered prefix. Inspect omissions in `scene.overflow`. The route graph permits up to
16 recipients per producer and rejects cycles before activation.

Use `events(tick)` in the play options to supply timestamped external occurrences. They target
the named emitter directly unless it publishes `external` to a channel. An event module can
read `event.position`, `event.velocity`, `event.normal` and `event.time`. Inspect the original
occurrence with `view.event(row)`.

Declare scalar `grids` with an ID, width and height. Ordered `passes` run after admission and
before renderer bindings. An `inject` or `blur` pass reads a completed grid generation such as
`heat@0` and writes the next one, `heat@1`. Blur averages each cell with its in-bounds axial
neighbors and alternates buffers between iterations. A `sample` pass reads a grid generation
at floored, clamped particle XY coordinates into a new scalar attribute. A `particles` pass
reads and writes successive emitter generations using assignment modules. Generation zero
starts each tick with the previous field and the current live rows. `play.passes` reports
actual visits including iterations. The portable limits are 128 passes, 128 iterations per
pass, 1,048,576 cells and 4,194,304 visits per tick at full capacity.

The portable implementation shares the recipe kernel's random sampling, turbulence and
admission policy. The composition clock owns seeking and particle lifetime. Scene-driven
libraries such as [three.quarks](https://github.com/Alchemist0823/three.quarks/blob/9d0445c5949c7da570f412ad7007efecd0357886/packages/three.quarks/src/ParticleSystem.ts#L966-L1098)
tie lifetime to scene attachment and use a different random stream for burst probability.

## Fluid fields

Call `createFluidField2D({ width: 128, height: 128, obstacles })` for a portable grid.
`obstacles` contains one byte per cell, X first. Nonzero cells block flow through all faces.
Call `step({ x, y, radius, vx, vy, dye, heat, density })` once per 60 Hz tick, or `step()`
to let the plume drift. Integer coordinates are cell centers. Velocity increments are in
cells per tick from −1 to 1. Scalars saturate at one. Positive `buoyancy` accelerates hot
cells along +Y. `dissipation` removes a fraction per tick. `reset()` clears the grid.

In a local emitter, clear velocity, apply `{ op: "field", source: "jet" }` and integrate.
Bind `sources: { jet: field.tracers }` and sample the particle program at `field.tick / 60`.
In a Pixi renderer module, `fluidTextures(field)` exposes `material` (dye, heat, density,
maximum coverage) and `velocity` (positive face speeds, pre-projection divergence).
Call `update()` before drawing and `dispose()` on release. These textures describe one
plane, suitable for a front-facing dye or smoke layer. A camera entering smoke needs a volume.

For a device-local grid, acquire `openComputeField(context.renderer, options, limits)`
from `@takten/render-pixi` inside the renderer scope. Bind `fields: { jet: field }` on
`Particles.compute` and step the grid before the matching particle tick. Both textures
are RGBA16F on that device. After device loss, reacquire the grid and its consumers.
Reserve `inspect()` for asynchronous diagnostics. `planFluidField(path, options, limits)`
checks the working set before allocation. The ceilings are 1,048,576 cells, 128 pressure
iterations, 4,194,304 cell visits per tick and 128 MiB. Lower `cells`, `work` or
`residentBytes` in the limits argument for a smaller target.

### Lit smoke and fire

Enable `graphics3D()` and import the volume functions from `@takten/particles`.
For a static or CPU-updated grid, use `bindVolumeTexture` with either WebGL2 or WebGPU.
The data is linear RGBA8 with X varying fastest, then Y, then Z. Green stores heat and
blue stores density. Each dimension can reach 256, with at least two Z slices and at
most 1,048,576 cells. The handle copies each complete grid and retains the latest copy
across device replacement, including a switch to WebGL2.

```ts
const smoke = bindVolumeTexture(app, {
  width: 32,
  height: 32,
  depth: 32,
  data: voxels,
  min: { x: -2, y: 0, z: -2 },
  size: { x: 4, y: 4, z: 4 },
  layer: 0,
  fire: 0xff902a,
  smoke: 0x897889,
  emission: 2,
  extinction: 2.3,
  lighting: 0.4,
  anisotropy: 0.6,
  samples: 16,
});
smoke?.update(nextVoxels);
// When the cast ends
smoke?.release();
```

For a simulated grid, enable `pixiRender({ layers, backend: "webgpu", particleCompute: true })`.
Startup checks dispatch, depth, 3D filtering and compositing.

```ts
const plume = bindFluidVolume(app, {
  field: { width: 32, height: 32, depth: 32, pressureIterations: 12, buoyancy: 0.09 },
  min: { x: -2, y: 0, z: -2 },
  size: { x: 4, y: 4, z: 4 },
  layer: 0,
  fire: 0xff902a,
  smoke: 0x897889,
  emission: 2,
  extinction: 2.3,
  lighting: 0.4,
  anisotropy: 0.6,
  samples: 48,
  maxSteps: 60,
  onOverflow: "error",
});
const source = {
  revision: "plume-1",
  injection(tick: number) {
    if (tick <= 10) return { x: 15.5, y: 4, z: 15.5, radius: 6, heat: 1, density: 0.7 };
  },
};
plume?.sample(elapsedTicks, source);
```

Create one handle per cast. Sample the elapsed integer tick before drawing and call
`release()` when the cast ends. Tick zero hides and clears the field. `bindFluidVolume`
returns `undefined` on profiles without qualified fluid compute. Headless runs return
`undefined` for both bindings.

Both paths integrate linear light through an axis-aligned world box between the near
plane and the first opaque surface or box exit. Heat emits light and density attenuates
it. The highest-priority visible directional light uses the Henyey–Greenstein phase
function. Positive `anisotropy` brightens backlit smoke, negative values favour front
lighting, and zero gives isotropic scattering. The default is zero and the renderer
clamps finite values to [−0.95, 0.95]. Ambient light and secondary directional lights
remain isotropic. Supply `fire` and `smoke` as sRGB hex colours.

Frozen targets retain their last published image. A simulated grid advances once across
all views. `samples` bounds steps per ray (1–128), `plan.maxSteps` bounds simulation ticks
per frame (1–128), and `plan.maxWork` reports the corresponding cell visits. Active
volumes share a limit of 128 MiB, 67,108,864 visits and 256 samples per pixel. Supplied
grids reserve eight bytes per cell for their CPU copy and device texture.

Keep `injection(tick)` reproducible from tick one and change `revision` when editing
earlier input. A new device, revision change or backward seek reconstructs from the origin.
If a gap or reconstruction exceeds `maxSteps`, `"error"` reports the missing interval.
Choose `"reset"` to clear the field and apply just the requested tick. Read `recovery`
after drawing for the latest reason, action, revision, target tick and executed steps.

## Budget

CPU particle programs and resident compute share the app's program budget. Low, medium and high allow 8, 24 and 64 MiB of buffers and 262,144, 1,048,576 and 4,194,304 visits per tick. Each play reserves its maximum on entry and releases it on cancellation. A tier reduction keeps live plays, restricting subsequent reservations. CPU `allocatedBytes` counts the typed arrays for system and emitter frames, attribute columns and both grid buffers. Each pass reports actual particle or cell visits across its iterations.

Ordinary trails and controlled bursts share 16,384, 65,536 and 262,144 trail points per tier. Each active ribbon reserves its authored point count until its tail expires. The same priority ceilings apply as for births. `trailPoints` reports reserved points and `omittedTrails` counts live particles currently missing a requested trail. The spatial renderer admits ribbon sections from the balance.

`particlesPlugin({ budget })` limits the particles alive at once, by `render.quality`: 600, 1200 and 2500 by default.

- Each effect has a `priority`: `impact`, `secondary` (default) or `ambient`; `emitEffect` can override it. `ambient` fills at most 60% of the budget and `secondary` 85%, so impacts always find room.
- Living particles are never removed: what does not fit is not emitted. A `secondary` or `ambient` one-off effect that does not fit is left out whole.
- Only the presentation counts. `SimParticles` are never left out, so the simulation is the same on every tier.
