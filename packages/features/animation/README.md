# `@takten/animation`

Keyframe clips, players, state machines with blend spaces, root motion, skeletons, inverse kinematics, jiggle bones, skins and skin sets. Playback in `app.world` is deterministic and rolls back. Players and state machines in `app.presentation` run on frame time.

```ts
import { names } from "@project/documents";

const app =
  yield *
  buildApp(
    createApp()
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(animationPlugin({ events: [HitboxOn], names, readText: platform.fetchText }))
      .use(hero), // controllers that use root motion come after the animation plugin
  );
const anim = app.get(Animations);
const swing = anim.clip("hero/swing.clip.json"); // starts loading
const idle = anim.clip("hero/idle.clip.json");
yield * app.get(Assets).whenLoaded();
play(app, player, swing, { fade: 0.1 });
queueClip(app, player, idle);
```

| Entry                         | For                                                                                          |
| ----------------------------- | -------------------------------------------------------------------------------------------- |
| `@takten/animation`           | Games. Plays compiled data only: no component registry, no reading of documents              |
| `@takten/animation/physics`   | Games with ragdolls: `animationPhysicsPlugin`. The only entry that needs `@takten/physics2d` |
| `@takten/animation/authoring` | `src/authoring.ts` of a project: the components, `animationKinds` and `animationCommands`    |
| `@takten/animation/debug`     | Development builds: `inspectAnimation` and the layer `animationDebug` for `@takten/debug`    |
| `@takten/animation/documents` | Tools and tests: the file formats, typed builders, edits of keys and the compiler            |
| `@takten/animation/editing`   | Editors: a pose without a step, the entities of parts, curves as the game plays them         |

Clips (`*.clip.json`), state machines (`*.machine.json`), skins (`*.skin.json`) and skin sets (`*.skinset.json`) are files in the assets folder. The build checks and compiles them, and `readText` gets the compiled form by the path of the source. Data of another version, or a file that was not compiled, is an error that names the file.

Set `capacity` to have more of a component than it has room for by default, e.g. `animationPlugin({ capacity: { JiggleBone2D: 1024 } })`. `IkChain2D`, `JiggleBone2D`, `SkinnedMesh2D` and `PhysicalBone2D` have 512, `RootMotion2D` and `AnimationCapture` 256, players, state machines and one-shots 1024, `AnimationPart` and `Bone2D` 4096. The Arena and every snapshot hold all of it, used or not.

## Layered visual effects

A `.vfx.json` asset describes a finite or sustained presentation effect at a point or on a moving anchor. Add `animationKinds({ registry, events })` in project authoring, or register just `vfxKind` from `@takten/animation/authoring`. For named particles, export the same `particleEffects` collection from project authoring that the game supplies to `particlesPlugin`. The [landing fixture](src/vfx/player.test.ts) plays twelve puffs and a separate shard burst.

```json
{
  "formatVersion": 2,
  "space": "planar",
  "layers": [
    {
      "id": "dust",
      "source": { "recipe": "landing-dust" },
      "start": 0,
      "duration": 0.75,
      "placement": { "kind": "ring", "count": 12, "radii": [130, 75], "radial": true }
    },
    {
      "id": "shards",
      "source": { "recipe": "landing-shards" },
      "start": 0,
      "duration": 0.95,
      "countScale": 12
    }
  ]
}
```

```ts
import { VisualEffects, visualEffectsPlugin } from "@takten/animation/vfx";
import { Assets } from "@takten/assets";
import { particlesPlugin } from "@takten/particles";

// Configure after assets and transform. Install the particle renderer for the target.
builder
  .use(particlesPlugin({ platform, effects: particleEffects }))
  .use(visualEffectsPlugin({ platform }));

// In scoped loading code, after loading any optional package that owns the files
const assets = app.get(Assets);
const landing = assets.asset("vfx", "landing.vfx.json");
yield * assets.whenLoaded([landing]);

// From presentation, for example inside app.onceEvent
const cancel = app.get(VisualEffects).play(landing, {
  seed: 42,
  x: 320,
  y: 180,
  clock: "scaled",
  overrides: { dust: { tint: 0xf1e1c9, sizeScale: 1.2 } },
});
```

Requesting a registered recipe for the first time connects its dependencies. Waiting on the composition includes textures and death children. A play requires the complete generation. A failed reload keeps the previous generation available. Use a stable event key, step and occurrence to seed simulation-driven presentation. Each direct call plays independently. Call `cancel()` as often as needed. Scene exit, recording jumps and app disposal release all plays. Clearing all particles also cancels delayed planar starts.

Use `start` for a controlled play. With `"lifetime": { "kind": "sustained", "tail": 0.3 }` the layer schedule repeats until stopped. A material-only effect can use an empty layer list. For example, a shield effect binds a presentation entity and sends independent impacts through the game's correction-aware event listener:

```ts
const play = app.get(VisualEffects).start(shieldHandle, {
  seed: 42,
  anchor: { world: app.presentation, entity: shell },
  clock: "scaled",
  parameters: { radius: 2 },
});
const unbind = app.onceEvent(
  Impact,
  (e) => e.owner,
  (e, step, occurrence) => {
    if (e.owner !== owner) return;
    play.send({
      name: "impact",
      key: owner,
      step,
      occurrence,
      values: { strength: e.strength, direction: [e.localX, e.localY, e.localZ] },
    });
  },
);
```

`play.setParameters({ radius: 3 })` validates the whole batch before publishing it. `hold()` freezes the sample and queues inputs until `resume()`. Call `unbind()` when the owner stops listening. `play.stop()` suppresses new emission and lets live output finish within the tail. `play.cancel()` retires it immediately. An anchor belongs to its World and entity generation. A spatial anchor can name a `bone` or `socket`. Losing an anchor cancels the play by default. Use `onAnchorLoss: "drain"` to finish at the last pose.

Read `play.sample` for the current picture or `play.inspect(seconds)` for a silent historical sample in local play time. A delayed event can specify `time` in the same units and a world-space `point` for conversion to `localPoint` at contact. `send` returns `accepted`, `duplicate`, `expired`, `unavailable` or `full`. An inspection outside retained history throws. At start, low, medium and high quality select limits of 2, 4 and 8 seconds, 256, 512 and 1,024 checkpoints, and estimated storage of 256 KiB, 512 KiB and 1 MiB respectively. The first limit reached evicts older checkpoints. A game recording jump via `app.notifyTimelineSeek` retires transient plays. An explicit single step advances them by one simulation step.

The first presentation frame samples time zero. The default real clock continues during a simulation pause. The scaled clock follows game time. Each layer spans `[start, start + duration)` in seconds, including its tail. Particle history uses completed 60 Hz ticks. A ring uses XY game units or XZ meters, with angles in radians. Slot i starts at `start + i * stagger` and uses `phase + 2πi/count` plus signed jitter below π/count. Radial placement turns the local launch direction with each slot. `placementScale` scales the radii. The planar options `zIndex` and per-ID `sizeScale`, `speedScale`, `countScale` and RGB `tint` control the bursts. The two count scales multiply. A file binding uses `{ "particle": "dust.particle.json" }`.

Set `source.output` on a program layer to draw a square at each particle’s world position. Set `size` in planar game units or spatial meters, `color` as a packed RGB integer and optional `opacity` from 0 to 1. Planar quads rotate by the particle’s `angle`. Spatial billboards face each camera. Omit `output` to run a simulation-only emitter.

Register read-only program sources in `configure` with `visualEffectsPlugin({ platform, sources: { hand } })`. Each source supplies a `kind` and `sample(tick, revision?)`. Return `{ revision, value }` for the requested version or `undefined` if it has expired. The editor, inspection and baking use the same registrations in an isolated preview. Keep the sampler independent of game startup. For a trace of up to ten seconds, pass `play.sourceRevisions` to `effects.trace(handle, options, { sourceRevisions })` to replay the recorded versions.

A material definition with `shader` exports its `vec4` output under the graph ID in `@project/shaders.gen`. Choose `planar`, `spatial` or `shared` for both variants. Connect a named input to `{ "node": "id", "port": "value" }`. The [shield graph fixture](../../backends/render-pixi/pixels/fixtures/encounter/assets/shield.vfx.json) uses two impact slots, local directions, view normals, a scrolling texture and scene color. Game code binds the texture and passes `vfxMaterialValues(shader, play.sample)` to the renderer. A graph input supplies an authored default, a parameter reads the current play, and an event node reads its named occurrence slot. An empty slot supplies age −1 and zero field values.

Declare the shader targets, parameter types and complete event payloads used by game code in `animationKinds({ registry, vfx })`, keyed by project-relative file. Edits and builds check these bindings even if the current graph has no wire reading them.

A CPU program layer can bind a material graph with `"material": { "id": "fade" }` alongside `source`. The graph runs once per live particle after the render modules. The renderer multiplies the base opacity by the graph’s scalar result clamped to [0, 1]. For example, a graph returning 0.3 and an output opacity of 0.5 give 0.15 coverage. Graphs bound through `uniforms` supply separate composition values.

For spatial games, register graphics3D, a spatial renderer and presentation capacity. Pass `spatialEffects` from `@takten/animation/vfx/spatial` as the plugin's `spatial` option. Use a world layer. The [spatial fixture](../../backends/render-pixi/pixels/fixtures/vfx/fx/elimination.vfx.json) combines a masked rigid model, floor plane and camera-facing sparks. Model sources accept a scene and require a material slot for overrides. Animate `keys` with local seconds mapped to numbers, RGB hex strings or timeline keys with easing. `allowedChannels(source)` reports the supported transforms and material fields. Blend enables opacity. A mask and texture enable cutoff. Billboards face each camera.

A composition supports 32 unique layers, 128 placements, 10 seconds through the last copy, 256 keys per track and 2,048 keys total. Each app permits 128 concurrent plays. Planar work is bounded by 16,384 capacity, 65,536 births including children, 262,144 trail points, 1,024 burst occurrences and 10 seconds of prewarm per recipe. Across the composition, prewarm is limited to 16,384 particle steps, summing each recipe’s capacity × placement count × prewarm ticks (30 Hz, rounded up). Use finite recipes and static collision planes. Scene wall queries require historical geometry. Low, medium and high tiers allow 256, 512 and 1,024 spatial instances, 32, 64 and 128 batches and 16,384, 65,536 and 262,144 triangles respectively, subject to available presentation entities.

A billboard can also use `{ billboard: { frames: ["sheet.png#xywh=0,0,64,64", "sheet.png#xywh=64,0,64,64"] } }`. These frames divide the layer duration into equal intervals. Sampling at half the duration selects frame two. A sustained layer wraps at its cycle boundary.

A plain billboard starts one world unit wide and tall. For a [reviewed square bake](../../tools/cli/README.md#review-and-publish-an-effect), `billboard.review.height` sets both dimensions to the captured orthographic span. Layer keys (`scale`, `scaleX`, `scaleY`) and anchor scale multiply that size around the center pivot. With height 6 and `scale` 0.5, the frame spans 3 × 3 world units.

In an isolated editor app, use `const handle = yield* effects.prepare(doc, file)` inside `Effect.gen`. Only the latest fully loaded and validated candidate replaces the scratch handle. Call `effects.preview(handle, options)` to sample it. Use `sample(seconds, mutedIds)` before `app.frame(0)`, read `costs` afterwards and call `cancel()` on close. Muting hides output while preserving admission.

For a live play in the same app, `effects.preview(handle, play)` samples recorded anchor motion and the stop boundary. Scrubbing before the stop resumes emission on the preview copy. The play must still be live, with its original generation and the start of the sampled cycle in its anchor history. Each preview uses the app’s current admission budget. Read `play.inspect(seconds).costs` for the original admissions.

In `costs`, recipes and spatial layers count placements. Programs count requested, admitted and dropped births since the active window opened. CPU programs report current live particles, allocated buffer bytes and the last tick’s pass visits. Compute programs report their reservation separately. Use the device inspection API for measured occupancy. `reason` identifies a limiting budget or a selected fallback.

A play captures particle definitions, including death children, before its first frame. Later edits affect subsequent plays. Replacing the underlying model retires plays that use the old geometry. Changing quality reallocates spatial copies at their current age. When a ring exceeds capacity, the admitted slots still span the full turn.

## Clips

A clip is a JSON file. Tests and tools can also write it in TypeScript, with every path, value, event and payload checked:

```ts
import { clipBuilder, compileClip } from "@takten/animation/documents";

const clip = clipBuilder({ components: [Transform2D, Sprite], events: [HitboxOn] });
const doc = clip({
  tracks: {
    "arm:Transform2D.rotation": {
      keys: { 0: 0, 0.1: { value: -0.6, ease: "backOut" }, 0.3: 1.8 },
    },
    "Sprite.flipX": { keys: { 0: false } },
  },
  sprites: { body: { keys: { 0: { sequence: "hero-swing", fps: 12 } } } },
  events: {
    hitbox: { event: "HitboxOn", part: "arm", keys: { 0.2: { on: true }, 0.28: { on: false } } },
  },
  sounds: { whoosh: { part: "arm", keys: { 0.15: "sfx/whoosh.mp3" } } },
  effects: { dust: { part: "foot", layer: "ground", keys: { 0.2: "fx/dust.particle.json" } } },
  clips: { face: { part: "face", keys: { 0: "hero/shout.clip.json" } } },
});
// `registry` is the one of the project's `src/authoring.ts`.
const swing = anim.defineClip("swing", compileClip(doc, "swing", { registry, events: [HitboxOn] }));
```

- Keys are in seconds and become whole thousandths of a step, so a key is shown with exactly its value on its step.
- `arm:` is the descendant with `AnimationPart { id: partId("arm") }`; without a prefix the track is on the animated entity. Tracks whose part or component is missing are skipped, because parts come and go; `missingTargets` lists them.
- Interpolation per key: every easing of `@takten/tween`, `step`, `smooth` (Catmull-Rom) and `bezier` with handles. Flags, names and asset paths switch. `shortest: true` turns angles the shorter way between keys.
- `loop` is `none`, `loop` (the last key runs into the first; put a key at the end to hold) or `pingPong`.
- Events and sounds are sent once per pass, in order, even if one step covers several of them or several rounds. Events need an `entity` field, which is filled in. Only the newest clip sends them, so an attack that is fading out cannot switch its hitbox on.
- `stopWithClip: true` on a sound track fades its sounds out when the clip ends, is paused or gives way to another one, or when the entity is gone, e.g. for a charge that can be interrupted. In a state machine the state counts, not the clip. Other sounds play to their end.
- A field that a tween also writes in the same step keeps the clip's value, and the log category `engine.animation` warns once per entity and field. `resetPose` and other single writes do not count: the tween goes on from there.
- Effects start at the part, turned and scaled like it, and stay there. They need `particlesPlugin` and must not loop; a rollback does not play them twice. For something that keeps coming out of a part, animate a `ParticleEmitter`.
- Colours are written as in scenes, e.g. `"#ff8800"`.
- Sound paths, effects, textures and sub-clips start loading with the clip. Playing a clip that has not loaded throws.
- Clips and state machines that the code of a project names by their whole path, e.g. `"hero/swing.clip.json"`, are there before step 0. The build finds them with the search of `takten audit`. For a path that is put together at runtime, and for files that are in a subpackage or need something from one, await `assets.whenLoaded([handle])` before the step that plays them.

- `fadeFrom: { run: 0.2 }` gives a clip its own crossfade from particular clips, in place of `AnimationPlayer.fade`.
- `imported` is a note of [`@takten/media/aseprite`](../../tools/media/README.md#taktenmediaaseprite) about what it wrote. Editors keep it, and games do not get it.
- `play(app, e, clip, { fade: 0.3, capture: true })` fades from what the fields held at that moment, e.g. after physics moved them.
- `seek` shows a clip, or the state a machine is in, at a time. Clips it has started on its parts by then move along, and those it starts later stop.
- A sound key can play a piece of a file: `{ sound: "steps.mp3", from: 0.4, duration: 0.2 }`.

`AnimationPlayer` also works without functions: setting `clip` plays it (in a scene document by name; load scenes with `resolveAsset: anim.resolveAsset`), crossfading over `fade` seconds. `reset` is a clip whose first frame is the rest pose: fields that the current clip does not animate return to it.

### Clip JSON format

Every `.clip.json` file is a JSON object (documents use objects keyed by path, id, or time in seconds rather than arrays). Every track entry **must** wrap its keyframes inside `"keys": { "<seconds>": ... }`:

```json
{
  "length": 0.4,
  "loop": "none",
  "tracks": {
    "arm:Transform2D.rotation": {
      "keys": {
        "0": 0,
        "0.1": { "value": -0.6, "ease": "backOut" },
        "0.3": 1.8
      }
    },
    "Sprite.visible": {
      "keys": { "0": true, "0.3": false }
    }
  },
  "markers": {
    "beats": { "keys": { "0.25": "land" } }
  },
  "events": {
    "hitbox": { "event": "HitboxOn", "part": "arm", "keys": { "0.2": { "on": true } } }
  },
  "sounds": {
    "whoosh": { "part": "arm", "keys": { "0.15": "sfx/whoosh.mp3" } }
  },
  "effects": {
    "dust": { "part": "foot", "layer": "ground", "keys": { "0.2": "fx/dust.particle.json" } }
  },
  "clips": {
    "face": { "part": "face", "keys": { "0": "hero/shout.clip.json" } }
  }
}
```

- Every track under `tracks`, `sprites`, `events`, `markers`, `sounds`, `effects`, and `clips` requires a `{ "keys": { ... } }` object. Time keys are non-negative canonical decimal strings in seconds (`"0"`, `"0.25"`, not `"0.10"`).
- Property tracks under `tracks` accept either a direct scalar value (`0`, `true`, `"#ff8800"`) or `{ "value": ... }` (with optional `ease`, `in`, `out` for numeric/angle/color fields).
- Boolean tracks require JSON `true` or `false` (never `0` or `1`). Boolean, enum, flags, and asset tracks switch discretely at each key and do not allow `ease`, `shortest`, `in`, or `out`.

### Game clips for 3D models

A `.clip.json` can link one take from the delivered model to the same clock, layers and cues as scalar tracks. Register `SwingContact` in both the authoring schema and `animationPlugin({ events })`.

```json
{
  "model": {
    "source": "models/courier.glb",
    "scene": "Model",
    "clip": "Swing",
    "mask": ["shoulder.right"],
    "includeDescendants": true
  },
  "events": {
    "hit": { "event": "SwingContact", "direction": "forward", "keys": { "0.25": {} } }
  },
  "markers": {
    "sound": { "keys": { "0.25": "swing" } }
  }
}
```

Omit `scene` to use the default scene. Omit `length` to use the take duration. An explicit length stretches the whole take to fit. A mask selects stable node IDs, optionally including descendants. An unmasked clip covers the whole hierarchy. The model clips of a machine share a source and scene.

Use `AnimationPlayer` or `AnimationStateMachine` on the actor. A matching `Model3D` makes it visible. Remove `ModelAnimation3D` before starting gameplay playback. A masked `playOneShot` can cover a shoulder while the base layers keep walking. With `additive: true`, the model adds translation and morph differences, multiplies scale ratios and applies a weighted rotation relative to the authored rest pose. Reference scales must be nonzero. Captured transitions store ten numbers per node plus its morph weights, up to 2,048 numbers per pose and 16 simultaneous captures by default. Adjust `capacity.ModelPoseCapture` for more actors.

`stopAnimation(app, actor)` holds the current base layers and leaves independent one-shots active. Pass `{ reset: true }` to hold the first frame of the reset clip. The Arena stores the held clips, times and weights until playback resumes, the driver is removed or direct playback takes over. A captured pose stores local transforms and morph weights in stable node ID order. A compatible model reimport can change glTF indices and sibling order while preserving held poses and snapshots. Direct playback releases the held capture immediately. Configure `capacity.ModelHold` for more than 256 simultaneous holds.

Event tracks accept `forward`, `reverse` or the default `both`. Entry keys fire once. A loop visits both edges and a ping-pong turn counts once with the incoming direction. The newest layer's dominant playing clip owns the crossings. Independent one-shots stop sending cues when interrupted, including during their outgoing fade. A negative speed starts at the end. Seeks are silent by default. `inspectAnimation` reports playhead ticks, event owners, outgoing transitions in priority order and model-space socket axes.

Tools pass a `ReadonlyMap<string, ModelAnimationData>` keyed by source as the fourth argument to `compileClip` or `compileAnimations`. The compiler resolves the selected scene, take and mask into the game clip. Headless playback reads the compiled data directly. Wait for dynamically selected clip and machine handles with `assets.whenLoaded` before their first step. Use `animations.proposedModels(changes, (world, entity, binding) => ...)` to inspect each actor's effective rig before publication. The callback covers both Worlds, including held poses and unchanged clips. Between steps, call `animations.replaceClips(new Map([[path, data], ...]))` with all the clips of a changed model. Both Worlds validate the new layers, machine bindings and active captures before the revision advances. For an editor sample, construct `new ModelPose(binding.source, binding.scene)` from `@takten/animation/documents` and call `pose.preview([{ binding, phase, weight: 1, mode: "mix" }])` with normalized phase. The fixed-step sampler uses glTF key times and the engine's deterministic math. Three.js handles inverse binds and skinning on each visual clone. The shared sampler lets the editor and headless games evaluate the same layers without a renderer or an additional animation runtime.

#### Parallel 3D machines

A full-body actor uses one _AnimationStateMachine_. Add up to two ordered machines when actions need independent transitions or interruptions. For example, this controller keeps the feet on the gait clock and blends an action over the shoulder and arm.

```json
{
  "parameters": { "strength": 0.8 },
  "start": "walk",
  "states": { "walk": { "clip": "walk.clip.json" } },
  "layers": [
    {
      "id": "reach",
      "machine": "action.machine.json",
      "mode": "override",
      "mask": {
        "include": ["shoulder"],
        "descendants": true,
        "exclude": ["hand"],
        "weights": { "shoulder": 0.5 }
      },
      "weight": "strength",
      "speed": 1,
      "sync": "base",
      "events": "active"
    }
  ]
}
```

A clip can also select a delivered take directly with `{ "library": "courier.glb", "take": "reach", "loop": "hold" }`. Use the stable take ID or name, an optional `binding` scene and `once`, `hold` or `loop`. Supply `animationPlugin({ modelTake })` to resolve these bindings for TypeScript definitions. File compilation resolves them with the clip generation. An additive layer takes `"reference": "rest"` or a sample such as `"reference": { "take": "neutral", "time": 0.1 }` in seconds. Each mask uses stable joint IDs. After descendant expansion and exclusions the clip mask restricts the result further. Only the base supplies root motion. One-shots, IK and sockets use the composed pose.

Use `animationLayers(app)` during a simulation step or `animationLayers(presentationAnimation(app))` for the display World. `setLayerWeight(actor, "reach", value)` controls literal weights. Drive a named weight through the base machine's `machineParameters` instead. All weights must be in [0, 1]. `setLayerParameter` and `triggerLayer` address the selected child instance, even when two layers share a machine asset. `readLayer(actor, "reach", out)` returns false for a missing binding and otherwise writes state, normalized phase, weight, transition share and binding generation.

Sync follows `base` or an earlier layer. Omit it to run at the layer's own signed speed. Zero weight keeps the clock moving and suppresses events. `events: "none"` mutes all crossings. Markers carry the actor, layer, binding generation and crossing ordinal. Seeks stay silent unless a forward presentation seek requests `emitMarkers`. With `sampleNow`, subscribers see the new pose immediately.

Each additional layer consumes one entity, one `AnimationStateMachine` and one `AnimationLayerState3D` slot in the actor's World. Set both sparse capacities in `animationPlugin({ capacity })`. The default budget is 128 extra layers per World. The Arena owns playheads and parameters so restored games can rebuild poses headlessly. Use `Model3D.skin` for geometry with matching joint indices, hierarchy, rest transforms and morph counts while keeping `Model3D.source` as the motion source.

### Movement, controls and sockets

Add `"rootMotion": { "node": "hips", "x": true, "z": true, "yaw": true }` under `model` for a locomotion clip. Select any of `x`, `y`, `z` and `yaw` on a rigid chain. By default all movement stays in the visual pose. With extraction, `animation.advance` writes the step's local displacement and yaw in radians to `RootMotion3D` and the pose retains the initial value of the extracted channels. The component stays on the actor until removed and clears to zero each step. A synchronized blend with an extraction clip advances its shared clock in this phase, even when that clip has zero weight. Parameter changes later in `update` affect the next movement request. Independent gestures without root extraction remain cancellable during `update`. The compiler records continuous yaw across turns, with a limit of 131,072 node evaluations per table. Schedule the movement system later in `update`, before physics. Convert to body units and heading once and submit one displacement to the controller. The controller commits actual travel, including collisions and support motion. Discard any blocked remainder. A physics-free game can apply the request directly. `RootMotion3D` and `SocketAttachment3D` each have room for 256 entities by default.

After physics, `animation.animate` prepares the blended pose with extracted movement removed. Each sample solves controls in declaration order before composing sockets. Supply `animationPlugin({ modelControls: (world, entity) => controls })` as a pure read of restorable state. Return immutable model-space targets and hints. Targets can follow another actor's socket even when this actor's playhead holds. Cyclic target references fail with the actor ID. A `reach` uses start, middle and end IDs, a pole and an optional tool offset in end-node space. An `aim` uses a local forward axis, a model-space up direction and an optional angle limit in radians. Each accepts a weight from 0 to 1. `modelPoseOf(app, actor)?.results` gives achieved transforms, reachability, fallback use and residuals in model units for reach or radians for aim. The editor can call `solveModelControls(scene, locals, controls)` to update local rotations in parent-first order.

Read `modelSocketOf(app, actor, "grip")` after animation for a world-space transform, or a model-space transform when the actor lacks `Transform3D`. Pass a final interpolation fraction for display. `modelPoseOf` borrows the current sample until the next evaluation. To hold a separate drawable with its own material and offset, call `bindModelSocket(app, item, { world: app.world, entity: actor }, "grip")`. The binding checks both entities, their World, the socket and the parent chain before writing `SocketAttachment3D`. In scene data, use the component's `actor` entity reference and `socket` name. Its `Transform3D` supplies the local offset. Keep it free of spatial parents. `modelAttachmentOf(app, item)` returns `null` for a broken link and the renderer hides it. Call `bindModelSocket` again to rebind. Restoring a snapshot restores the playheads, interrupted actions and captured poses. Derived poses rebuild from those values.

### Contact targets and inspection

Supply `animationPlugin({ modelContacts: (world, actor) => contacts })` as a pure read of restorable simulation state. Each completed step and each restore sample controls and contacts at the committed `world.tick`, including empty lists and held playheads. A contact gated on `world.tick === 2` appears after two steps and releases after the third. Edits between steps change the state a snapshot captures. Playback prepares that state before the first `beforeStep` hook, even if a display frame already sampled it. Supply new step inputs in `beforeStep` or later so `preUpdate` can read the previous tick's socket. Reading after `animation.animate` inside a step can also request a sample of the in-progress state.

For a presentation actor, call `setPresentationContacts(presentationAnimation(app), actor, contacts)` in `FRAME_ORDER.poseInput` and pass `[]` on release. The presentation input lasts until replacement, driver removal, actor destruction or a timeline reset. Only the animation player or state machine drives the model. Pose controls run first, then contacts in array order, then sockets. Captures store the underlying blend so an interruption applies the current adjustment once.

```ts
const weight = contactWeight(beat, approach, landing, lift, release);
setPresentationContacts(presentationAnimation(app), actor, [
  {
    id: "left sole",
    kind: "plant",
    start: "hip.L",
    middle: "knee.L",
    joint: "ankle.L",
    marker: "toe.L",
    offset: { x: 0, y: -0.03, z: -0.08 },
    plane: contactPlane(actorToWorld, support),
    lock: anchorInModelSpace,
    tilt: 0.4,
    weight,
  },
]);
```

All positions and distances use model units. A marker identifies a descendant, with its offset in marker space. `contactPlane` converts a world point and outward normal through the full actor transform. A plane query can instead sample the model-space probe and return `undefined` over a gap. A plant projects the anchor onto this surface and retains the authored foot roll. Store the anchor relative to the support and transform it to current model space on each sample. With no lock, `stride` scales reach from the hip along a direction. `followers` transfer the driver's translation and rotation to separate skin joints while preserving each joint's local scale. A pin fits a two-bone chain to a point, a displacement or a joint. A target with `actor: { world, entity }` resolves that partner's joint at the same sample time, including socket attachments. Keep dependencies acyclic and in the same World.

A warp translates or rotates a joint around the selected point without changing extracted travel. A clearance probe measures distance to a plane and optionally turns a joint around a model-space axis up to a limit in radians. Read `modelPoseOf(app, actor)?.contacts` after posing, or pass contacts as the third argument to `ModelPose.preview` for standalone local sampling. Each borrowed result reports the final position, requested target, influence, residual distance and remaining penetration of the declared probe. Partial influence can leave a residual. Check `reachable` for chain limits, unresolved support or blocked turns. Mesh collision and movement still belong to the game's geometry and physics systems.

### Presentation playback

With `createApp({ presentationEntities })`, a prefab spawned into `app.presentation` can use the same `AnimationPlayer`, `AnimationStateMachine` and named `AnimationPart` components. Pass `presentationAnimation(app)` to animation controls such as `play`, `seek` and `machineParameters`. Load the clips before playing and flush queued prefab components before calling those controls.

Register visual-only fields with `builder.presentationComponent(VisualPose)` in the shared App configuration and add the definition to the project's authoring registry to key it in a clip. When loading a presentation prefab, pass `app.presentationComponents` as its component map. Headless Apps share the presentation schema for clip loading. Presentation-only components are outside the recorded simulation arena.

```ts
const target = presentationAnimation(app);
const { root } = spawnPrefab(target, viewPrefab);
target.world.flush();
play(target, root, intro);
seek(target, root, elapsedSeconds);
```

- `animationPlugin({ presentationClock: "real" })` uses real frame time by default. Use `"scaled"` to follow `app.time`. To drive a pose from an external clock, set `AnimationPlayer.playing` or `AnimationStateMachine.playing` to `false` and call `seek(target, root, seconds)` as the clock changes.
- **Sampling & marker timing contract**:
  - By default (`sampleNow: false`), `seek(target, root, seconds)` updates the clip/state/sub-clip playheads and marks them pending; the pose is sampled on the next `app.frame(...)` (or simulation `step()`). Multiple `seek` calls in one frame coalesce, using the first seek's origin (excluded) and the final seek's destination (included) and `emitMarkers` flag.
  - Pass `seek(target, root, seconds, { sampleNow: true })` to sample the entity's pose (and any sought sub-clip child parts, plus `SkinSet` dressing) synchronously before `seek` returns so reading animated components on the same frame returns the updated pose.
  - When `sampleNow: true` is combined with `emitMarkers: true` in presentation mode, crossed forward markers are delivered synchronously right after posing (so marker callbacks also observe updated components) and consumed so they do not fire again on the next `app.frame(...)`. Backward seeks and `emitMarkers: false` emit no markers (and clear any prior deferred marker range for that entity). Seeks clamp at the clip end, including for looping clips.
- During a seek, markers in a looping sub-clip are visited only on the first pass.
- A marker track such as `markers: { beats: { keys: { 0.25: "land", 0.75: "reveal" } } }` delivers `{ entity, name }` on crossings in the presentation World, either globally via `animationPlugin({ onPresentationMarker })` or per entity via `onEntityMarker(target, entity, handler)`. `onEntityMarker` automatically unsubscribes when `entity` is destroyed and returns a manual disposer. A track can name a `part` to emit with that part's entity ID. Simulation players ignore markers, and presentation players ignore simulation events, sounds and effects.
- Open the prefab and select its player to preview its pose in the editor timeline. Marker keys can be added, edited, moved and undone there. Scrubbing only samples the pose.

## Unified Declarative Timelines

Takten separates motion into two layers:

1. **Procedural TypeScript motion**: `@takten/tween` and `@takten/ui`'s `timeline()` / `animate()` for dynamic, staggered, and reactive motion.
2. **Unified declarative timeline kernel (`UnifiedTimelinePlayer`)**: one shared curve, easing, bezier, marker, cue, and sub-clip engine in `@takten/animation` (`TimelineDocSchema`, `parseTimeline`, `validateTimeline`, `serializeTimeline`, `compileTimelineDoc` in `@takten/animation/documents`) with pluggable `TimelineTargetAdapter`s (`kind -> adapter`):

- **Entity Components** (`createEntityTimelineAdapter` from `@takten/scene` / `@takten/scene/runtime`): targets scene/prefab entities by stable name or part ref (`Component.field`) and refreshes `GlobalTransform2D`.
- **UI Nodes** (`createUiNodeTimelineAdapter` from `@takten/ui`): targets TSX-mounted `UiNode`s by `sourceId`/`focusId` directly on visual paint channels with zero signal writes or layout passes.
- **Camera** (`createCameraTimelineAdapter` from `@takten/animation`): drives `Camera2D` + `Transform2D` entities or plain camera rig objects.
- **Audio Cues** (`createAudioCueTimelineAdapter` from `@takten/animation`): dispatches one-shot sound cues through `@takten/audio` (`emitSound`).
- **Sub-Clips** (`options.subclips` and `createSubClipTimelineAdapter` from `@takten/animation`): evaluates nested timelines or custom sub-clip targets with `start`, `duration`, `clipIn`, `speed`, and `loop`.

```ts
import {
  createAudioCueTimelineAdapter,
  createCameraTimelineAdapter,
  createUnifiedTimelinePlayer,
} from "@takten/animation";
import { compileTimelineDoc } from "@takten/animation/documents";
import { createEntityTimelineAdapter } from "@takten/scene/runtime";
import { createUiNodeTimelineAdapter } from "@takten/ui";

const compiled = compileTimelineDoc(timelineJson, "cutscenes/intro.timeline.json", { registry });
const player = createUnifiedTimelinePlayer(compiled, {
  adapters: {
    entity: createEntityTimelineAdapter({ app, targets: sceneInstance }),
    ui: createUiNodeTimelineAdapter({ ui }),
    camera: createCameraTimelineAdapter({ app, targets: { main: cam } }),
    audio: createAudioCueTimelineAdapter({ world: app.world, assets: app.get(Assets) }),
  },
  subclips: { "ui/banner": bannerTimeline },
  onMarker: (m) => {
    /* handle named timeline markers */
  },
});

player.seek(0.5, { scrub: true }); // Deterministic visual/component sampling with zero markers or cues
player.advance(1 / 60); // Exact timestamp-ordered markers/cues with epoch-guarded re-entrancy
```

### Spatial sequences

Give a `.timeline.json` a `spatial` section to direct a scene on the game's fixed-step clock. Register `animationKinds({ registry })` in the authoring entry and `animationPlugin({ readText: platform.fetchText })` in the game. The build validates each timeline and loads a main-package path named in game code before the first step.

```json
{
  "duration": 180,
  "spatial": {
    "scene": { "id": "arrival" },
    "stepRate": 60,
    "shots": [{ "time": 0, "id": "walk", "camera": "follow" }]
  },
  "tracks": [
    { "target": { "kind": "camera3d", "id": "follow", "property": "x" }, "keys": { "0": 1 } },
    { "target": { "kind": "camera3d", "id": "follow", "property": "y" }, "keys": { "0": 2 } },
    {
      "target": { "kind": "camera3d", "id": "follow", "property": "z" },
      "ease": "bezier",
      "keys": { "0": 8, "180": 4 }
    },
    { "target": { "kind": "camera3d", "id": "follow", "property": "targetX" }, "keys": { "0": 0 } },
    { "target": { "kind": "camera3d", "id": "follow", "property": "targetY" }, "keys": { "0": 1 } },
    { "target": { "kind": "camera3d", "id": "follow", "property": "targetZ" }, "keys": { "0": 0 } },
    {
      "target": { "kind": "camera3d", "id": "follow", "property": "track" },
      "keys": { "0": "guest" }
    },
    {
      "target": { "kind": "camera3d", "id": "follow", "property": "focalLength" },
      "keys": { "0": 35 }
    },
    {
      "target": { "kind": "camera3d", "id": "follow", "property": "aperture" },
      "keys": { "0": 2.8 }
    }
  ],
  "markers": [{ "time": 95, "name": "open" }],
  "cues": [{ "time": 95, "target": { "kind": "audio", "id": "door.wav", "property": "play" } }],
  "subclips": [
    {
      "target": { "kind": "actor", "id": "guest", "property": "action" },
      "clip": "Wave",
      "start": 60,
      "duration": 60
    },
    {
      "target": { "kind": "subtitle", "id": "guest", "property": "line" },
      "clip": "arrival.hello",
      "start": 65,
      "duration": 45
    }
  ]
}
```

- `scene` is a layout path or a scene definition with optional parameters. Each cut names a shot and a reusable camera. The first cut is at step zero. Every cut includes its first step. A sequence of 180 steps displays steps 0 through 179. A final curve key at 180 can set the endpoint.
- Eye and target coordinates use metres. A discrete `track` selects a subject and turns target coordinates into offsets. An empty string returns to absolute aim. Pass a resolver in the same coordinate system and, optionally, a stage transform as the third argument of `cameraAt`.
- Choose either `focalLength` in millimetres or `fovY` in degrees. `sensorHeight` defaults to 24 mm. The result includes a vertical angle in radians for `Camera3D`. An `aperture` in f-stops enables depth of field. Focus follows the aim point unless a `focusDistance` track sets the depth in metres. `maxBlurRadius` defaults to eight physical pixels.
- Use `clipAt(kind, id, property, step)` for actions, subtitle keys and audio spans. They end at the first excluded step. The source position in steps is `clipIn + (step - start) * speed`. Use `valueAt` for actor or prop channels such as position and visibility. The game supplies live bindings, movement constraints, localized text and action controllers.
- Keep the playhead in an Arena field. At scene entry, register it with the animation library for inspection and export. Read the accepted version on each step or frame. During normal forward playback, pass the events of each visited step to gameplay and the audio adapter once. Equal-time markers precede cues. A restore reads the restored cursor. A skip settles gameplay and releases voices. Sampling a display frame dispatches no events.

```ts
const animations = app.get(Animations);
const handle = animations.timeline("arrival.timeline.json");
context.onCleanup(
  animations.bindSpatialSequence(handle, () => (state.playing ? state.step : undefined)),
);

// In a presentation frame, after the timeline loads.
const sequence = animations.spatialSequenceOf(handle);
const shot = sequence.cameraAt(state.step, resolveGuest);
setCameraShot3D(app.presentation, camera, shot); // from @takten/camera
const caption = sequence.clipAt("subtitle", "guest", "line", state.step)?.clip;
```

For a sustained sound, use a subclip with an audio target and a sound asset path in `clip`. At scene entry, create one `createSpatialAudioPlayer(app, { priority, fadeIn, fadeOut })` and register `context.onCleanup(player.dispose)`. Fades use seconds. Call `player.update(sequence, step)` from the audio frame and `player.stop()` on early exit. After a seek or audio unlock the player joins the active intervals at their current source positions. For single sounds use `createAudioCueTimelineAdapter` in the forward step. The adapter and editor use `timelineCueSound(cue)` to resolve a string payload, a payload's `sound` or the target ID, in that order.

A preview or movie passes `sequence.spatial.scene` to the game, then calls `assertSpatialPlayhead(app, file, sequence.stepRate)` at startup and at each displayed picture. It checks the bound asset path, the App's fixed rate and the cursor against `app.stepIndex`. Store gait phase, aim blends and other accumulated motion inputs alongside the simulation clock so a restored state produces the same pose on a zero-time redraw.

Use `validateSpatialSequence` and `compileTimelineData` from `@takten/animation/documents` for authoring. `replaceTimeline(path, data)` updates a single App under the same handle. `spatialPlayhead()` reports the bound file and current step, or `undefined` outside playback. For an isolated sample call `compileSpatialSequence` on the validated document. The same curve and event compiler handles ordinary timelines and spatial sequences.

## State machines

### When to use `AnimationStateMachine` vs direct clip playback

- **Use `AnimationPlayer` (`play`, `queueClip`, `playOneShot`)** for simple props, UI/presentation intros, or 1–2 clip sequences where gameplay already owns the sequence (`torch`, `chest.open`, `play(app, e, swing)` followed by `queueClip(app, e, idle)`).
- **Use `AnimationStateMachine` (`defineMachine`)** for characters and multi-state actors driven by gameplay state: continuous locomotion/blend spaces (`speed`, `aim`), priority-based interrupts (`hit` interrupting `run` or `attack`), exit-time chains (`atEnd` / `after`), crossfades between states, grouped sub-states (`air/jump`, `air/fall`), or deterministic rollback-safe transitions with `AnimationStateChanged` events.

Do not attach both `AnimationPlayer` and `AnimationStateMachine` to the same entity. Additive or priority overlay reactions (such as a hit flash or recoil over locomotion) still work on top of a state machine via `playOneShot`.

### Authoring with TS-as-Data (`defineMachine` and `extendMachine`)

`defineMachine` is the canonical first-class API for authoring animation state machines in TypeScript — with full parameter, state, and target inference, real TypeScript transition predicates `(ctx) => boolean`, composable variants via `extendMachine`, deeply-frozen inspectable `metadata`, and synchronous registration without `.machine.json` files or `.takten/animation.d.ts` codegen patches:

```ts
import {
  AnimationStateMachine,
  Animations,
  animationPlugin,
  defineMachine,
  enumParam,
  extendMachine,
  machineParameters,
} from "@takten/animation";

const RUN_THRESHOLD = 0.1;
const canMove = (speed: number, stunned: boolean, dashing: boolean) =>
  (speed > RUN_THRESHOLD && !stunned) || dashing;

export const locomotionMachine = defineMachine("locomotion", {
  params: {
    speed: 0,
    stunned: false,
    dashing: false,
    stance: enumParam(["unarmed", "armed"], "unarmed"),
  },
  initial: "idle",
  states: {
    idle: {
      clip: "hero/idle.clip.json",
      tags: ["locomotion", "grounded"],
      transitions: [
        {
          id: "startRun",
          to: "run",
          when: ({ params: p }) => canMove(p.speed, p.stunned, p.dashing),
          fade: 0.1,
        },
      ],
    },
    run: {
      clip: "hero/run.clip.json",
      speed: "speed",
      tags: ["locomotion"],
      transitions: [
        {
          id: "stopRun",
          to: "idle",
          when: ({ params: p }) => !canMove(p.speed, p.stunned, p.dashing),
          fade: 0.1,
        },
      ],
    },
  },
});

export const heroMachine = extendMachine("hero", locomotionMachine, {
  params: { attack: "trigger", hit: "trigger" },
  states: {
    idle: {
      transitions: [
        {
          id: "idleAttack",
          to: "attack",
          when: ({ params: p }) => p.attack && !p.stunned && p.stance === "armed",
        },
      ],
    },
    attack: {
      clip: "hero/attack.clip.json",
      loop: false,
      tags: ["combat"],
      transitions: [{ id: "attackEnd", to: "idle", atEnd: true, fade: 0.08 }],
    },
    hit: {
      clip: "hero/hit.clip.json",
      loop: false,
      tags: ["combat", "stagger"],
      transitions: [{ id: "recover", to: "idle", atEnd: true, fade: 0.1 }],
    },
  },
  anyState: [
    {
      id: "takeHit",
      label: "Hit Interrupt",
      to: "hit",
      when: ({ params: p }) => p.hit,
      priority: 10,
      allowSelf: false,
      fade: 0.05,
    },
  ],
});

// Synchronous startup registration (or register at runtime via `anim.defineMachine(heroMachine)`):
const app =
  yield *
  buildApp(
    createApp()
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(animationPlugin({ machines: [heroMachine], readText: platform.fetchText })),
  );

const anim = app.get(Animations);
const heroHandle = anim.machine(heroMachine); // fully typed without .takten/animation.d.ts
yield * app.get(Assets).whenLoaded([heroHandle]);

const e = app.world.spawn();
app.world.add(e, AnimationStateMachine, { machine: heroHandle });
const params = machineParameters(app, heroHandle);
params.set(e, "stance", "armed");
params.set(e, "speed", 1);
params.trigger(e, "attack");
```

- **Parameters (`params`)**: finite numbers (`speed: 0`), booleans (`stunned: false`), single-evaluation triggers (`hit: "trigger"`), and closed string enums (`enumParam(["unarmed", "armed"], "unarmed")`) stored deterministically as integer indices inside the Arena (up to 16 parameters total; snapshot and rollback safe).
- **Transition predicates (`when`)**: pure synchronous TypeScript functions `(ctx) => boolean` receiving `{ params, time, normalizedTime, atEnd, state }`, supporting arbitrary boolean expressions, parentheses, shared constants, and helper functions. Predicates MUST be pure and deterministic.
- **`anyState` and deterministic ordering**: `anyState` transitions can interrupt from any state (with `allowSelf` defaulting to `false` so states like `hit` or `dead` do not restart themselves unless `allowSelf: true` is set). Transitions are evaluated in descending `priority` order, breaking ties deterministically by declaration order (`anyState` in array order, then the current state's `transitions` in array order).
- **Triggers (`atEnd`, `after`, `when`)**: every transition requires at least one of `when`, `atEnd: true`, or non-negative `after` (seconds in state). Optional `fade` (crossfade seconds), `ease`, `sync`, `id`, and `label` control blending and debug/editor labels.
- **Composition (`extendMachine`)**: derives a new validated machine from a base machine without mutating it, merging `params`, `groups`, and `states`, and appending `transitions` and `anyState` by default (or transforming via `(prev) => next`).
- **Inspectable metadata (`machine.metadata`)**: `defineMachine` and `extendMachine` eagerly validate every state, parameter, and transition target and return a deeply-frozen object whose `metadata` (`initial`, `params`, `states`, `groups`, `transitions`, `anyState`, `tags`, `clips`, `label`) is ready for Editor graph inspection.
- **Groups and blend spaces**: slash-separated state names like `"air/jump"` and `"air/fall"` form group `"air"` (`groups: { air: "air/jump" }`). States support `clip` (with optional `at: "<numberParam>"`), `blend`, `add`, `loop` override (`boolean | LoopMode`), `speed` (number or number parameter), and `tags`.
- A transition can interrupt another one's crossfade without a jump. At most four crossfades overlap; a fifth drops the oldest layer.
- A trigger is seen by the next evaluation only. Buffering a press belongs to the input.
- Clips of a blend space are stretched to stay in step, and only the one with the most weight sends events.
- `travel(app, e, "ready")` goes to a state by the shortest way through the transitions. Their conditions do not count, but `atEnd` and `after` do. A transition of higher priority that applies goes first and ends the journey.
- `{ blend: { x: "weapon", nearest: true, fade: 0.1, points } }` switches between its points with a crossfade, inside whatever motion it is part of.
- `{ clip: "aim", at: "pitch" }` shows the clip at the second a parameter says instead of playing it.
- `playOneShot` covers just the fields its clip animates, on a player or a state machine, and fades in and out. `additive: true` adds the change instead.
- Up to three one-shots play at once. Additive ones add to all others, so a recoil stays visible while a hit covers the same field. Where two that cover have the same field, the higher `priority` is shown, then the newer one. A clip that already plays starts again. With three others playing, the lowest priority gives way, then the oldest; a new one lower than all of them does not play.
- A new one-shot does not end the ones before it: their events go on. `stopOneShot(app, e, clip)` ends the one with this clip, without `clip` all of them, and `isOneShotPlaying(world, e, clip)` asks for one.

### Legacy `.machine.json` & `stateMachine` format

Existing asset-pipeline projects and editor tooling continue to support `*.machine.json` files (and the `@takten/animation/documents` `stateMachine` / `compileMachine` / `machineTypes` helpers):

- Each `*.machine.json` file is a canonical JSON object keyed by id/name (`parameters`, `start`, `groups`, `states`, `transitions`, optional `editor`), with parenthesis-free string `when` expressions (`&&` / `||` over `<boolOrTrigger>`, `!<boolOrTrigger>`, `<number> <op> <literal>`) and optional sub-machine inlining (`{ "machine": "other.machine.json" }`).
- Runtime wiring loads `anim.machine("hero.machine.json")` via `readText` and `takten types` generates `.takten/animation.d.ts` via `machineTypes`. See [machineSample.test.ts](src/machineSample.test.ts) for a complete `.machine.json` sample and [machineDef.test.ts](src/machineDef.test.ts) for TS-as-Data `defineMachine` / `extendMachine` tests.

## Root motion

### Character motors

Import `CharacterRoot` and `characterAnimationPlugin` from `@takten/animation/physics`. Install the binding after `animationPlugin()` and enable `motors: true` in the physics plugin. The physics plugin can come before or after the binding.

- For a model, put `CharacterMotor3D` on the capsule and `CharacterRoot` on its simulation child with a player or state machine and an extracting model clip. Use a positive uniform scale. The binding stores the child's initial rigid basis, scales each local stride once and rotates it by the pre-turn world heading. Extracted yaw then turns the child. Collision retains control of the body.
- For a sprite, add `RootMotion2D` and `CharacterRoot` with `space: "planar"` to the motor entity or its animated child. The binding uses `rootMotionOf` and applies the remaining parent basis. A visual seek contributes zero travel.
- Use one producer per body. The default `blend: "add"` combines the stride with steering. With `"replacePlanar"`, active playback replaces velocity-derived planar travel even during a stationary stride. Pausing or calling `stopAnimation` releases steering at the next `animation.advance`. Vertical integration, independent pushes and carry still apply. Contact spends the blocked part of a stride.

The binding samples extraction in `kinematicDrive`, after `update`. The motor resolves in `characterMotion`. The next `preUpdate` calls the optional `characterAnimationPlugin((app, actor, motion) => …)` callback once per newly committed result. Reattaching a motor starts feedback with its first new result. Use its `gait`, `phase`, `takeoff` and `landed` to set animation controls before the next advance. A display frame never advances that feedback cursor.

In Play, select the actor or motor with the Animation debug layer on. The rows show the committed step, owner and generation, gait, world root, pending displacement, requested and realized carry, achieved travel, support and collision normals. Socket transforms use world coordinates. Pausing and rewinding read the selected step's stored result.

### Direct control

```ts
world.add(hero, RootMotion2D); // or { part: partId("hips") }

// In a system of `update`, of a plugin added after the animation plugin:
const way = rootMotionOf(world, hero, v2.vec2());
world.set(hero, CharacterController2D, { vx: way.x / dt, vy: way.y / dt });
moveAndSlide(app, hero);
```

The position and rotation tracks of the root then no longer move it. `RootMotion2D` holds how far they go in this step, over any number of rounds, mixed like the pose. A looping walk needs its last key at the end of the clip, or it walks back into the first one.

Entities with `RootMotion2D` are moved on in `update`, all others in `postUpdate`, where every pose is written. So a controller moves its character in the step that shows the pose the motion belongs to. What it starts or sets after that (clips, one-shots, parameters, triggers) still shows in the same step; its motion begins in the next one, as a clip shows its first frame for one step. The step itself still has the motion of what played before. A controller that runs before `animation.advance`, because its plugin was added earlier, gets the motion of the step before.

## Skeletons

```ts
const upper = spawnBone(world, { name: "upper", parent: body, length: 12 });
const lower = spawnBone(world, { name: "lower", parent: upper, x: 12, length: 10 });
world.add(lower, IkChain2D, { target: handGoal }); // two bones
world.add(tail, IkChain2D, { target: lure, bones: 6, solver: IK_SOLVERS.fabrik });
world.add(ear, JiggleBone2D, { frequency: 4, damping: 0.2, gravityY: 400 });
```

Bones are entities with `Transform2D`, `Bone2D` (rest pose, length, limits) and `ChildOf`. IK runs on the animated pose of the step and works under moved, turned, uniformly scaled and mirrored parents.

`Inherit2D` of `@takten/transform` makes a bone ignore the rotation or the scale above it, e.g. a foot that stays level while the leg turns. Clips, IK, jiggle and skins respect it. The solver `ccd` refuses chains with such a bone inside, and physical bones do not know it.

A `JiggleBone2D` lags behind and swings. Put it on every bone of a strand. It swings around the pose of the clips and IK, or around the rotation the bone was given if nothing animates it. It is the spring of `springStep`: how fast it swings and dies down does not depend on the step rate.

In a long strand with little damping each bone drives the next one harder. The end of a bone then swings past its joint, and the bone turns round within a step. That never grows without limit, as the end stays within the length of the bone from its goal, but it can take long to come to rest: in a test of 64 strands of eight bones, thrown about for 5 seconds, 2.4 seconds at a damping of 0.7, 5 at 0.4 and 29 at 0.1. Use 0.4 or more for such strands.

Until the spring was shared with `springStep`, jiggle bones swung a little further or less far depending on the step rate (8% at 8 swings per second). Angles differ from then by 0.002 radians in the median of that test, and by up to half a turn for a moment where a bone turns round a step earlier or later. Recorded hashes of scenes with jiggle bones do not fit any more.

`SkinnedMesh2D` bends a textured mesh (a "skin" asset) by the bones below its entity, or below `skeleton`. Add `pixiSkinnedMeshes()` of `@takten/render-pixi` to see it. The vertices are computed on the CPU into one array per mesh. `skinVertices` returns them for the simulation. The mesh is drawn around the bones in their rest pose; `binds` in the skin has the matrices of bones that were somewhere else when it was made.

### Skin sets

A skin set (`*.skinset.json`) is one look of a character: textures, anchors and meshes by the names of its parts.

```json
{
  "parts": {
    "hat": { "texture": "hero/helmet.png", "anchorY": 1 },
    "cape": { "skin": "hero/cape.skin.json", "texture": "hero/cape.png" },
    "plume": { "texture": null }
  }
}
```

```ts
world.add(hero, SkinSet, { set: anim.skinSet("hero/iron.skinset.json") }); // loads its images and meshes too
world.setField(hero, SkinSet, "set", anim.skinSet("hero/gold.skinset.json")); // at any time
```

The next step dresses the parts; what plays goes on. It is simulation state, so a rollback brings the old look back. `texture: null` shows nothing. A part that a set does not name stays as it is, so sets to choose from should name the same parts. After adding a part, set `SkinSet.shown` to 0 to dress it too. A clip that writes the same field wins while it plays, and the build warns about it.

For a presentation entity, set `SkinSet.set` in `app.presentation` or add an asset key such as `"SkinSet.set": { "keys": { "0": "hero/iron.skinset.json" } }` to a clip. The animation frame applies the selection before drawing. Use a single texture writer for each part.

### Attachment frames

Name sockets on a skin set part. For a sprite, measure from the top left of its trimmed image. For a bone, measure from the joint in local space. Angles are in radians.

```json
{
  "parts": {
    "hand": {
      "texture": "hero/glove.png",
      "sockets": { "grip": { "x": 4, "y": 8, "rotation": 0.1 } }
    }
  }
}
```

```ts
import { AttachmentSampler2D, attachmentBox2D } from "@takten/animation";

const sampler = new AttachmentSampler2D(app);
const axe = { id: "axe", socket: "grip", x: 1, order: -1 };
const held = sampler.sample(hero, "hand", alpha, axe, frameForTexture);
const box = attachmentBox2D(held, { width: 16, height: 40 }, 0.5, 0.9);
```

Pass `app.presentation` as the second constructor argument for a display rig. Use the renderer's interpolation `alpha`. The sprite callback receives the current texture handle and returns the original image `width` and `height`, optional `trimX` and `trimY` and, for frame-specific points, a replacement `sockets` map. The sampler reads the displayed skin and applies the anchor, sprite flips and parent transform once. For a bone, omit the callback. A missing socket reports the item's ID and requested socket.

For a part already parented to the rig, call `resolveAttachment2D(frame, item)` directly with the local sockets and pivot in original pixels. Omit `frame.matrix` to keep the attachment local. Supply a matrix to transform into a different space. Use the returned `visible` and `zIndex` (host order plus item order) for drawing. The box helper converts an image with a fractional anchor into a center-rotated TSX rectangle. Apply its signed `scaleY` for reflections. For a sheared ancestor, use the full matrix to draw the quad.

The game owns outfit selection, occlusion, entity creation and resource release. Sample again after a frame or skin change and after restore. Destroy the equipped view on detach or despawn. Keep gameplay choices in the World for rollback. A sampler retains no item handles. Eggsplode uses the same socket data for combat and inventory, with eyebrow clearance applied to the chosen item before sampling.

See [Bind a 2D arm and rehearse an action](../../tools/editor/characters.md) for the editor workflow.

### Ragdolls

```ts
import {
  addPhysicalBone,
  animationPhysicsPlugin,
  setPhysicalBones,
} from "@takten/animation/physics";

builder.use(physics2dPlugin({ backend })).use(animationPhysicsPlugin);

for (const bone of [hips, chest, head]) addPhysicalBone(world, bone, { radius: 5, follow: 0.2 }); // from the top down
setPhysicalBones(world, hero, true); // falls on with the speed the animation had
setPhysicalBones(world, hero, false);
play(app, hero, getUp, { fade: 0.4, capture: true });
```

Each bone gets a body and a joint to the physical bone above it, limited by `minAngle` and `maxAngle` of its `Bone2D`. Until it falls, the body follows the animation, so it can be hit. While it falls, clips, IK and jiggle leave its place alone.

`PhysicalBone2D.active` and `follow` belong to one bone: a hit arm can hang while the rest is animated. `follow` is the part of the way to its animated angle that a falling bone turns in each step: 0 is limp, 1 holds the pose as far as collisions and joints let it.

In a scene, give a bone with a `length` the component `PhysicalBone2D: { radius }`, and no body of its own. Its body and joint are built at the end of the first step. A `Collider2D` it has keeps everything but its shape.

## Editing

```ts
// src/authoring.ts of the project
import {
  animationKinds,
  authoring as animation,
  animationCommands,
} from "@takten/animation/authoring";

export const registry = new ComponentRegistry({ names }).use(transform, sprite, animation);
export const animationEvents = [HitboxOn]; // what clips may send; the build needs it too
export const dataKinds = animationKinds({ registry, events: animationEvents });
export const commands = animationCommands;
```

- The files then have the checks, undo and saving of scenes. They have no arrays and leave defaults out, and mistakes are reported together, each with its JSON pointer.
- `clip.insertKey`, `clip.moveKeys`, `clip.scaleKeys` and `clip.deleteKeys` edit keys, which are named by section, track and time: `{ section: "tracks", id: "arm:Transform2D.x", time: 0.2 }`. `data.set` changes everything else. `moveKeys` and the others in `@takten/animation/documents` do the same to a document, e.g. to draw a drag.
- `clip.record` sets several properties at one time, creates the tracks they need and keeps the ease of keys that are there.
- `machine.renameState` (also for a group), `machine.deleteStates` and `machine.renameParameter` reach every mention in the file. Machines that states stand for keep their own names. `editor` in a machine holds where its graph shows states, groups and `*`; games do not get it.
- `showPose(app, root, clip, seconds)` writes a frame between two steps: parts, clips started on them, inverse kinematics and matrices. `partEntities` says which entity a part is, and `trackCurve` gives the value over time as the game plays it. `playedTime` is the moment that the game shows after so many steps, and `cueStep` the step in which it sends an event.
- `names.rename` reaches the layers and other named fields that clips animate, the layers of their effects and the buses of their sounds. A name that the project no longer has is an error of the build.
- Use `anim.replaceClips(new Map([[path, compiledClip], ...]))` between steps to publish a group of related clips in one revision. The library checks every candidate and its machine bindings before moving simulation and presentation playheads into the new generation.
- `anim.replaceClip`, `replaceMachine` and `replaceSkin` replace what may be in use, between two steps; the next step or frame shows it. Snapshots from before do not fit any more.
  - Whatever is past the end of a shorter clip goes to its end; what had finished goes on in a longer one. Paused entities show the change too. A loop mode that does not fit a blend space in use is refused.
  - The states of a machine, its running crossfades, its parameters and the goal of `travel` go on under their names. An entity whose current state is gone starts over, with its parameters as they are. Load new clips first: a machine in use that names one which has not loaded is refused, and the old one goes on.

## Debugging

`inspectAnimation(app, e)` of `@takten/animation/debug` returns what an entity plays: each layer with its state, weight, time and clips, the parameters, the id of the transition that led to the current state, where `travel` is going, and the one-shots. It only reads, so hashes stay the same. `animationDebug` shows this for a picked entity, or for the animated one it is a part of, and draws bones (green: jiggle, orange: moved by physics) and the targets of inverse kinematics.

## Other tools

### DragonBones

Use `@takten/animation/import` in a tool to turn DragonBones 5.5 JSON into editable prefabs, clips, meshes and skin sets. The official players evaluate their own armature graphs and clocks. Conversion uses Takten's clip compiler, part lookup, IK solvers and skinning so the same documents work with fixed steps, pose previews and rollback.

```ts
import { importDragonBones } from "@takten/animation/import";

const { documents, issues } = importDragonBones({
  text: await Bun.file("art/knight_ske.json").text(),
  atlas: await Bun.file("art/knight_tex.json").text(),
  folder: "heroes/knight",
  layer: "actors",
  bakeDeformationHz: 60,
});
```

Review each `issues` entry by armature and source location before replacing generated files. Resolve each difference, approve the conversion or export rendered frames. Keep project components on a containing prefab. The importer returns document text keyed by path. Supply the atlas image relative to `folder`, or omit `atlas` and provide individual images at `<folder>/<name>.png` or paths returned by `texture(name)`.

- **Motion.** Each armature starts its default clip. The rest clip resets fields between actions. Combined bone frames and separate translation, rotation and scale tracks use the animation's frame rate and duration scale. Rotations follow authored turns and close loops along the short arc. Display selection, draw order and bend direction switch at keys. A tween value of `-2` holds the previous value. Per-timeline timing overrides and finite repeats above one require review.
- **Nested armatures.** An always-attached child keeps its own prefab, bone names and player. The slot transform places it under the parent bone. Matching action names, attachment actions and targeted play keys select child clips. Equal-length loops use a single pass of the child per parent cycle so entry markers fire once. Review independent periods, animated attachment changes and interleaved slot ordering. Default seeking is silent.
- **Cues.** Frame events and sound names become presentation markers, with `sound:` prefixed to sounds. Simultaneous cues follow armature, bone and display timeline order, including repeated names. Pass local marker and sound tracks in `cues`, keyed by armature and animation name. Removed clips, missing parts, times past the end and marker ID conflicts reject conversion. Marker payloads require separate handling.
- **Meshes and skins.** Select a skin set to change appearance, including a set to restore the default. A `share` reference expands a uniquely named mesh from the specified `skin` or `default` into independent geometry. The display keeps its own texture and transform. Review this conversion in `issues`, especially for named slots where the [official parser](https://github.com/DragonBones/DragonBonesJS/blob/64b6c69/DragonBones/src/dragonBones/parser/ObjectDataParser.ts) looks up an empty slot name. Missing or ambiguous sources are reported and skipped. Set `bakeDeformationHz` to the playback rate to sample default-skin deformation before bone blending. Each displacement uses the linear part of the slot pose. The previous skin holds between samples. Limits are 240 Hz, 10,000 intervals per track and one million baked vertices per armature. Review changes to alternate meshes that share a baked track.
- **Atlas and appearance.** Sprite scale accounts for atlas density. Pivots use the untrimmed image and mesh UVs account for packed margins. Missing, duplicate, rotated and out-of-range regions require a corrected atlas. Sprite and mesh materials support normal, add, multiply, screen, erase and subtract. Review other modes and nested blending against the intended backdrop. Multipliers clamp to 0–100%. Bake additive color offsets into the art. A static half-turn skew reflects the vertical axis. For other skew or animated shear, use rendered frames. Author collision bounds separately from bounding-box displays.
- **IK.** Weights use hundredths. Each solve starts from the authored pose. `twoBoneSequential` turns the shoulder first and aims the forearm from the partially rotated elbow. For a zero-length tip, its transformed local X axis supplies the heading while the chain keeps its actual reach. The [C++ timeline](https://github.com/DragonBones/DragonBonesCPP/blob/f696143045e07b7c4c4590bdd95534e9e8074b37/DragonBones/src/dragonBones/animation/TimelineState.cpp#L981-L1033) interpolates weights. The [JS player](https://github.com/DragonBones/DragonBonesJS/blob/64b6c69/DragonBones/src/dragonBones/animation/TimelineState.ts) reads the current key during a tween, so its animated IK poses can differ.

**Reference checks.** The [import tests](src/import/import.test.ts) use DragonBonesCPP `f696143` for animated IK and DragonBonesJS `64b6c69` with the corresponding static IK weights for the deformed mesh. At 60 Hz, steps 0, 15, 30, 45, 59, 60 and 75 cover keys, intermediate poses, the last displayed frame, the wrap and the next pass. Two 10-unit bones reaching (10, 10) at half weight with negative bend put the elbow at (7.07107, 7.07107) and the forearm's unit axis at (0.92388, 0.382683). The tests also cover a mirrored parent, coincident joints, a target at the shoulder and one beyond reach. The nested JS fixture dispatches `start`, `flash`, `sound:bell` on entry and at the loop boundary.

The official [body sample](https://github.com/DragonBones/DragonBonesJS/tree/64b6c69/Pixi/Demos/resource/you_xin/body) with its atlas and a 60 Hz bake produced 671 documents. Comparing the 73 vertices of slot `1046` through all ten deforming clips against the official Pixi 8 adapter gave a maximum source-space distance of 0.0302 pixels across 1,090 sampled poses. This measures geometry before rasterization. Takten evaluates authored Bézier curves directly. The reference player interpolates a sampled approximation, so intermediate poses can differ.

### Spine

Import authorized PNG sequences as sprite clips. Takten ships no Spine runtime or decoder for Spine JSON or binary skeletons. The [Spine Runtimes License](https://esotericsoftware.com/spine-runtimes-license) (November 14, 2026) requires each end user to hold an Editor license unless the developer qualifies under the [Editor License §2](https://esotericsoftware.com/spine-editor-license) (December 11, 2026). Under §2.4, toolkit users creating or modifying apps that contain the runtimes need their own licenses. Redistributing a runtime integration requires the license and copyright notice. Distributed products cannot substitute for the Spine Editor when authoring for the runtimes.

In [Spine's PNG export](https://esotericsoftware.com/spine-export), select the animation and skin, output one file per frame, set **FPS**, enable **Maximum bounds** for equal dimensions and disable **Pack**. Use the same **Crop** rectangle across clips to keep the origin fixed. Clear **Include last frame** if the last pose repeats the first in a loop. Check additive slots against the intended backdrop. Over a transparent background, Spine only blends them additively where they overlap other artwork. Keep the original project for rig edits.

For these exports or independently drawn frames, pass 1 to 100,000 texture paths in playback order with positive whole-millisecond durations. PNGs carry no event track, so supply markers at frame starts. For fractional frame durations, round successive frame boundaries in milliseconds and subtract them to avoid accumulating drift.

```ts
import { imageSequenceClip } from "@takten/animation/import";

const move = imageSequenceClip([
  { texture: "hero/0.png", milliseconds: 70, markers: ["start"] },
  { texture: "hero/1.png", milliseconds: 190, markers: ["step"] },
]);
const text = JSON.stringify({ ...move, loop: "loop" }); // Save as move.clip.json
```

Play the clip on a presentation entity with `Sprite` and `AnimationPlayer`. Subscribe with `onEntityMarker` to receive simultaneous markers in the order supplied. The default loop mode is `none`.

**Interchange check.** Riley Gombart published [Animated Top Down Survivor Player](https://opengameart.org/content/animated-top-down-survivor-player) under [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) with PNGs and accompanying Spine source. We used the published `feet/walk` PNGs directly. All 20 frames (172 × 124) matched their lossless PNG atlas regions byte for byte after RGBA decoding, including 19,301 translucent pixels. Headless playback at a test rate of 20 FPS repeated every second for two cycles with test markers at 0, 250 and 750 ms. This checks the published frames and clip playback only. The [independent test](src/import/sequence.test.ts) uses two original PNGs with unequal durations and checks loop timing, marker order and silent seeking.
