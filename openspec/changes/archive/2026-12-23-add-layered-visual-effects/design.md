# Design

## Context

See [the proposal](proposal.md) for the intended author workflow. The design targets short, art-directed events. Frostline is a top-down voxel shooter with moving actors, a shrinking safe zone and layered elimination effects.

Two probes on the existing paths guide the design.

- A planar burst emitted twelve stationary particles at twelve candidate points on an ellipse with radii 130 and 75. Seeds 1 through 100 produced a mean of **7.9 distinct positions** and zero complete rings. The point sampler [selects with replacement](../../../../packages/features/particles/src/kernel.ts#L451). Authors need control over emitter placement independently of particle randomness.
- A custom subclip starting at 0.2 s sampled local time 0.3 s at 0.5 s. Seeking to 0.1 s deactivated it. Advancing to 0.95 s crossed a cue while the final sample was already outside the clip. [Timeline sampling](../../../../packages/features/animation/src/timeline.ts#L983) and event delivery serve different purposes.

The existing WebKit [batch fixture](../../../../packages/backends/render-pixi/pixels/particleChecks.ts#L28) ran with twenty same-image emitters of 100 particles each. Both WebGL2 and WebGPU reported 2,000 live particles at the end and a median of one draw over 300 measured frames. The existing assertion checks only a median of at most two draws. Require the full live count alongside that limit. Composed effects, transparency cost and mobile frame times still require measurements.

## Goals / Non-Goals

**Goals**

- Play one prepared, cancellable effect at a fixed origin. Expose enough controls to shape timing, silhouette, material animation and variation. Let authors verify a specific frame in the editor and the game.
- Keep planar effects affordable in busy play. Add spatial output for a small number of distinct, art-directed forms and let the existing backend own the device, depth, lighting and visibility.

**Non-goals**

Continuous attached effects remain with existing emitters. This change excludes general spatial particle simulation, animated skeleton emission, scripted expressions, recursively nested compositions, material graphs, gameplay callbacks, audio and camera control. Scene-dependent wall queries require past world geometry for accurate scrubbing and fall outside the reproducible composition profile. Existing recipe entry points retain their full behavior.

## Decisions

### Why native composition

The supplied clip shows a bright impact at 5.97 s, an open silhouette and airborne debris at 6.30 s and a darkening tail at 6.63 s. At 24 s the editor displays separate flower, glow, particle and rock tracks. This informs the controls and visual acceptance frames. The asset format and material techniques below are design choices. Epic's [Niagara overview](https://dev.epicgames.com/documentation/en-us/unreal-engine/overview-of-niagara-effects-for-unreal-engine) describes a shared timeline for several emitters and different renderers. Unity's [BurstSpread](https://docs.unity3d.com/6000.0/Documentation/ScriptReference/ParticleSystemShapeMultiModeValue.BurstSpread.html) distributes particles evenly. Takten needs that control one level higher so an author can repeat a complete dust recipe or a petal model.

Use the existing [Bun 1.5.0 and TypeScript 7.1.2 toolchain](../../../../package.json#L43) and the [pinned PixiJS and Three.js backend](../../../../packages/backends/render-pixi/package.json#L36). Measure pickup feedback and the elimination burst with overlapping layers. Keep the twelve-puff and twelve-shard landing as a planar regression fixture.

| Route examined              | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Game code or animation cues | Existing [effect keys](../../../../packages/features/animation/src/clip.ts#L212) dispatch bursts at a part. Keep them for that use. Editing and seeking the entire event requires a time interval and independent control of each play. Remove the game's manual spark placement and update loop.                                                                                                                                                                                                                                                                                                                                                               |
| PixiJS particle container   | [ParticleContainer](https://pixijs.com/8.x/guides/components/scene-objects/particle-container) optimizes drawing. Takten's [mesh path](../../../../packages/backends/render-pixi/src/particles.ts#L37) already batches compatible bursts with neighboring sprites. Replacing it would leave timing, placement and cancellation to the application.                                                                                                                                                                                                                                                                                                              |
| three.quarks 0.18.0         | Its [batch renderers](https://github.com/Alchemist0823/three.quarks/blob/9d0445c5949c7da570f412ad7007efecd0357886/CHANGELOG.md#L3) cover WebGL and WebGPU. [Burst probability](https://github.com/Alchemist0823/three.quarks/blob/9d0445c5949c7da570f412ad7007efecd0357886/packages/three.quarks/src/ParticleSystem.ts#L1093) and [circle radius](https://github.com/Alchemist0823/three.quarks/blob/9d0445c5949c7da570f412ad7007efecd0357886/packages/quarks.core/src/shape/CircleEmitter.ts#L77) use `Math.random()`. Reproducing those options from a seed would require changing the sampling path, alongside integration with planar admission and replay. |
| EffekseerForWeb             | The [web player](https://github.com/effekseer/EffekseerForWeb/blob/main/PackageData/README_en.md) can share a WebGL context. It adds a backend-specific WASM runtime, its own effect assets and an update and draw lifecycle. Integrating those would duplicate Takten's existing asset and playback paths.                                                                                                                                                                                                                                                                                                                                                     |

### Ownership and reuse

| Owner                                         | Existing contract                                                                                                                                                                                                                                                        | Change and rationale                                                                                                                                                             |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@takten/animation`                           | [Unified timeline and adapters](../../../../packages/features/animation/src/timeline.ts#L135), [document compiler](../../../../packages/features/animation/src/editing/timelineDoc.ts)                                                                                   | Own the composition, instance clocks, placement and binding. The package already depends on particles and graphics3d. A reverse import would create a cycle.                     |
| `@takten/particles`                           | [Playback](../../../../packages/features/particles/src/emitters.ts#L87), [shots](../../../../packages/features/particles/src/shots.ts#L76), [budget](../../../../packages/features/particles/src/budget.ts)                                                              | Own all particle history, admission and views. Add controlled, per-instance sampling and release to the existing path. A fire-and-forget burst alone cannot reclaim one preview. |
| `@takten/graphics3d` and rendering backends   | [Presentation drawables](../../../../packages/features/graphics3d/src/components.ts#L13), [surfaces](../../../../packages/backends/render-pixi/src/three/materials.ts#L18), [instance eligibility](../../../../packages/backends/render-pixi/src/three/instances.ts#L94) | Use existing components and camera passes. Keep planar batches on the existing PixiJS 8.23.0 and native paths. Only the spatial backend sees Three.js 0.188.0.                   |
| `@takten/assets`, commands, session and build | [Loader dependency tracking](../../../../packages/assets/src/registry.ts#L147), [animation data kinds](../../../../packages/features/animation/src/kinds.ts#L90), [project compilation](../../../../packages/tools/build/src/sceneCompiler.ts#L152)                      | Extend file discovery, validation, reference edits and delivery in place. Reuse asset readiness, replacement, history and errors.                                                |
| `@takten/editor`                              | [Particle workspace](../../../../packages/tools/editor/src/plugins/particles/model.ts), [shared timeline](../../../../packages/tools/editor/src/ui/timeline.tsx#L420)                                                                                                    | Add composition rows and the existing project inspector workflow. The game player supplies the preview.                                                                          |

Host I/O, acquisition and disposal use Effect 4.2.0 services and scoped layers during app construction. Configuration and build inspection stay device-free. Frames, queries, samplers and the particle kernel stay synchronous. No new third-party runtime is required.

### One source and one play operation

A versioned `.vfx.json` document under the project's assets owns `space` (planar or spatial) and an ordered `layers` list. Each layer has a stable ID, a tagged source, start, duration, optional placement and supported local keys. Times use seconds, angles radians, planar distances game units and spatial distances meters. Derive the end from the latest copy. A single space per document keeps the origin, camera and units unambiguous.

A planar source selects **either** a named TS recipe **or** a particle file. Reuse `defineEffect`, `extendEffect`, `effects.handle` and the file reader. For tools, supply the same frozen recipe collection used by `particlesPlugin({ effects })` to the composition data kind through project authoring. Check its bindings against the actual runtime registry before playing. This keeps code-defined data in its original module and avoids scanning arbitrary expressions. The editor links to that source and edits file recipes through their existing kind. A spatial source selects a rigid model scene and optional surface slot, a textured plane or a billboard.

Planar landing fixture with color and size supplied at play time.

```json
{
  "formatVersion": 1,
  "space": "planar",
  "layers": [
    {
      "id": "dust",
      "source": { "recipe": "landing-dust" },
      "start": 0,
      "duration": 0.75,
      "placement": {
        "kind": "ring",
        "count": 12,
        "radii": [130, 75],
        "phase": 0.15,
        "jitter": 0.15,
        "radial": true
      }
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

Register an opt-in composition player in `@takten/animation`. The proposed game contract is `app.get(VisualEffects).play(handle, options)` returning an idempotent cancel function. Use the existing asset handle and `whenLoaded` before the event. Resolve placement, seed, clock, render layer, optional planar z-index and typed per-layer overrides at play. A placement multiplier scales offsets independently of recipe size and speed. Reject wrong spaces, unknown IDs, incompatible overrides and unready references with source context before creating children. Each play snapshots inputs. Instances progress from queued to playing to completed or cancelled.

Use the existing `DataKind` and animation normalization path. Resolve all references in one snapshot including texture, curve, gradient, child effect, model and surface dependencies. Distinguish recipe names from file paths when renaming. Extend the existing [code reference pass](../../../../packages/tools/build/src/references.ts#L40) for literal uses and trace structured dependencies for package ownership. Dynamic and optional-package uses require explicit preload.

Register dependencies synchronously inside the asset loader's `needs`. For a named recipe, call `effects.handle(name)` inside `needs`. Startup validates and declares registered definitions. Their first lookup through `effects.handle` or `effects.file` connects child recipes and textures, allowing the game to load an optional package first. The lookup records the dependency so `assets.whenLoaded([composition])` transitively waits for its textures in a rendering app. Publish only complete generations on a frame boundary. An accepted edit resamples the preview at its current age, and a failed or stale candidate leaves the prior generation available.

### Reproducible time and placement

Compile each placement to a subclip targeting its layer and slot. Reuse the timeline's numeric and color samplers. The effect adapter enforces `[start, start + duration)`, including an explicit end check because generic subclips include their endpoint. The window includes any desired particle tails. A layer may empty sooner. Sample the current age directly so an expired flash never reappears after a long frame. No visual layer depends on a marker firing.

- Schedule once before presentation transforms and camera collection and feed the particle pass before it builds views. Requests received after collection start at the next sample. A new play samples zero on entry. Use `FrameInfo.realDt` by default and `dt` for scaled playback. Honor explicit single-step, editor pause and recording seeks through the existing execution phase and timeline hooks. Background time contributes zero.
- For history-dependent particles advance the existing kernel on a composition-local 60 Hz grid from layer entry, retaining completed ticks and sampling at the last completed tick. Derive the target tick from absolute local time with a consistent boundary rule. Apply zero-time births once. Curves and spatial transforms sample at the requested time. On reverse seek or input changes, rebuild silently from the same seed and entry, including trails, forces, collision planes and permitted death children. The existing [prewarm shortcut](../../../../packages/features/particles/src/emitters.ts#L200) skips expired history. It cannot establish equivalence for these layers.
- At unchanged admission, preview and runtime share the same evaluation. Maintain a private preview budget, advance through all relevant starts in time order and mask muted output after evaluation. Cancel superseded seek work in bounded chunks and publish only the newest completed frame. A game recording seek instead discards transient plays as the current particle service does.
- Use `app.onceEvent` at the game event boundary for simulation-driven plays. Use the event's stable key, step and occurrence for the seed. Direct presentation calls represent distinct plays. Derive independent streams with `@takten/math` hashing of the root seed, stable layer ID, slot and purpose. Separate angular jitter from particle randomness. Neither step logic nor `world.rng` observes admission, cameras or preview controls.
- Slot `i` of `N` starts at `start + i × stagger`. Its angle is `phase + 2πi/N + δ` with signed jitter bounded by the authored value, strictly below `π/N`. Use deterministic sine and cosine to place the copy at `(rx cos θ, ry sin θ)` in XY or XZ. Radial orientation rotates the local launch axis by θ before applying the recipe's spread. Equal angular sectors on an ellipse have different arc lengths.

Explicit cancellation releases queued starts, particle history, trails, children and spatial entities for that play. Scope exit, scene exit and timeline jumps use the same release path. Ordinary burst disposal must also clear controlled output without resurrecting it on the following frame.

### Rendering and cost

Planar copies enter the existing shot priority order and use its live particle budget. The driver supplies the desired local sample and ownership to particle playback. The particle pass advances each controlled copy once, avoiding a second frame delta. Keep existing recipe capacities and ordinary burst semantics. For simultaneous equal-cost copies compute the admissible count before emitting, then select evenly distributed original slots (for twelve down to six, use 0, 2, 4, 6, 8, 10). For staggered starts apply admission when due. Never evict live particles. Report capacity versus priority rejection separately.

The spatial entry is imported only by spatial clients. Create ordinary presentation entities for a bounded number of rigid copies. Animate transforms around authored pivots, surface tint, masked cutoff over a painted alpha ramp, blended opacity and billboard dimensions. A billboard faces each eligible camera. Use masked petals for the main silhouette, a transparent floor plane for the expanding ring and small billboards for sparks. Retain existing instance batching for compatible opaque or masked copies. Blended surfaces depth-test against opaque geometry, disable depth writes and retain separate per-camera ordered draws. Batch-local sorting alone cannot interleave unrelated transparent objects.

Check source expansion before allocating. Initial design limits for the fixtures are 10 seconds, 32 layers and 128 expanded placements per composition. Cap work from keys, recipe capacities, repeated bursts, prewarm and child chains before expansion. Bound concurrent instances, spatial drawables and triangles by tier and presentation capacity. Prefer reducing decorative copies ahead of the primary outline. Expose admitted copies, particle count, projected coverage estimate, material changes and per-view measured submissions. Shared draws count once. Compare against the existing render audit and record actual host costs before tuning defaults.

### Author workflow

Open a composition in the particle workspace, select a layer, edit its source binding or keys, drag its interval and inspect the result at a pinned seed and time. Mute, solo, preview looping, quality and orbit are local inspection controls. Commit one gesture via the shared revision-checked command path. Escape, lost capture or a stale revision restores accepted data. Use existing localized controls, dock layout and keyboard ownership. Keep loaded editor modules out of client builds.

## Risks / Trade-offs

- **Playback history can be expensive.** Limit source expansion and seek work, measure a backwards drag through the longest permitted trail and check rapid replacement. Permit a checkpoint cache only if measurements justify it.
- **Animated materials can churn.** The surface cache currently keys opacity and cutoff by value. Measure creations and disposal over repeated plays. Reuse mutable bindings owned by the animated instance where values vary, protecting shared resources and held views.
- **Large transparent areas can dominate a small particle count.** Exercise overlapping effects at gameplay resolution. Measure coverage separately from actual device frame time. Retain the primary silhouette when reducing fill.
- **Spatial geometry participates in picking.** Exercise held views and live entity reuse under the existing displayed-frame pick semantics. Check restart during the elimination burst.

## Migration Plan

1. Prove the planar landing with named dust and shard recipes through the public player and an isolated planar fixture. Check budget, isolation, preloading, cancellation and scaled versus real clocks.
2. In Frostline replace lethal debris with an authored impact, expanding shock wave, unfolding rigid shards and afterglow. Exercise pickups, HUD, fog, combat, restart and replay.
3. Exercise the expanding ring, staggered inner and outer petals, sparks and afterglow from opposite cameras with an occluder and a held portrait in the renderer fixture.
4. Verify WebGL2 on web, WeChat and Douyin, optional browser WebGPU, native planar rendering and desktop editor preview. Inspect the release graphs, package limits and scene teardown. Revert the consuming asset and call site together if acceptance fails. Avoid a permanent dual-play path.
