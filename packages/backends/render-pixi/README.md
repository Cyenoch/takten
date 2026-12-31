# @takten/render-pixi

This backend implements [`@takten/render`](https://github.com/Cyenoch/takten/tree/main/packages/render) with PixiJS 8 and optional [Three.js views](#mixed-2d-and-3d-frames). It uses WebGL2 by default. Browser games can request WebGPU.

## A frame on the GPU

- **Batches.** Sprites, text, shapes, particles and small meshes share Pixi's batches with one batcher of our own (`src/batcher.ts`). A flash or additive blending does not end a batch.
- **Sprites with a custom shader** are instances (`src/shadedSprites.ts`). Neighbours in the draw order with the same shader, image file, `map` and blend mode are one draw call; parameters, colour and flash come with each sprite. All of them in a layer are sent in one write before the first is drawn. WebGPU then picks a run with `firstInstance`, WebGL2 by moving the start of the attributes. Dynamic offsets are not needed: no sprite has uniforms of its own.
- **One submit on WebGPU** (`src/gpuFrame.ts`). Pixi submits after every `render`, and a frame with bloom has 14 of them. Buffer writes take effect at once and Pixi reuses its buffers between passes, so submits alone cannot be put off. The writes of a frame go into one upload buffer, and copies in front of each pass bring them where they belong. A write to a texture cannot be put off, so it sends what is finished first: a frame that fills an atlas in the middle of drawing has two submits.
- **A steady frame makes no GPU objects.** On WebGPU the image files of a batch are a bind group, and Pixi numbers them in the order in which they are drawn. Here every file has a place that stays, in a table of as many as a shader can read (`src/textureTables.ts`), and a batch uses any table that has its files. So another order, or fewer of the files, needs no new one. A batch that shows what another camera drew does not use the tables, because WebGPU forbids binding what is being drawn to; there a new order still makes a bind group.
- **Shaders are compiled ahead** by `render.prepare()`, see below.

## Ordered sprite materials

Opt in on a `ShaderDef` with `spriteBatch: "mixed"` for a local treatment such as opacity or a cutout. Use up to 16 floats across scalar and vector parameters. The ordinary treatment samples the source directly. Both paths apply per-sprite tint, opacity and hit flash. A signed, one-based source slot shares an attribute with the shader clock, preserving the 16-attribute limit. Pixi supplies the device sampler limit. The source selector uses at most eight samplers. The renderer reserves one more for the material map and another for the normal texture in the surface pass. Each binding has its own sampler.

Plain sprites between compatible normal-blend treatments in the same parent can join their draw. The renderer keeps the sorted order. It leaves the leading and trailing stretches of ordinary sprites in the standard batcher. Independent programs, different auxiliary maps, camera targets, blend modes and clip groups retain their draw boundaries. Program and map edits invalidate the affected instructions on the next frame.

The normal pass reuses the sprite instance layout, with surface strength, specular response and opacity in place of the two packed colours. It uses the same per-instance parameters and time. An auxiliary map or normal texture change starts a new run. Normal meshes already contain world positions, so their WebGPU shaders need only the global transform. The pool keeps the peak number of surface sprites across all views of the previous frame.

Request a [frame diagnostic](../../render/README.md#numbers-and-parts-for-tools) and inspect `batchBreaks`. Locate a submission using `view` (camera, world, seat and optional destination), `passId` and zero-based `drawIndex`. For ECS sprites the first submitted sprite provides its full `entity`, `world`, `texture` handle and `material` name. `sourceSlots` reports available bindings. `ineligible` identifies an independent program, a parameter-capacity fallback or a target read.

| Reason                                      | Boundary                                                              |
| ------------------------------------------- | --------------------------------------------------------------------- |
| `initial`, `render_target_switch`           | First draw of a pass or a different destination                       |
| `texture_limit`, `texture_sampling`         | Source capacity or incompatible alpha convention                      |
| `material_map`, `target_read`               | Auxiliary image change or completed camera texture                    |
| `shader_change`, `pipeline_switch`          | New program, topology or rendering pipe                               |
| `blend_mode`, `non_opaque_additive`         | Blend change or separate additive run on a transparent target         |
| `mask_switch`, `fading_group_filter`        | Mask operation or isolated fading group                               |
| `instance_limit`, `material_over_16_floats` | Uniform block chunk or large material submitted through the mesh path |

Run `bun packages/backends/render-pixi/pixels/run.ts work-` with and without `--webgpu`. In WebKit, the 1280 × 720 scene with 4,000 moving sprites, 2,000 particles and bloom took 14 calls on both backends for 500 consecutive treatments, every eighth sprite, 2,000 single-source treatments and 2,000 alternating between two sources. The independent program controls took 1,012 and 2,013 calls in the interleaved and alternating scenes. The iOS 26.5 simulator ran the WebGL2 checks with eight source slots. The older timing table below predates mixed submission.

## Mixed 2D and 3D frames

Install [`graphics3D()`](https://github.com/Cyenoch/takten/tree/main/packages/features/graphics3d) in the game configuration and select the Pixi renderer. The [Afterglow example](https://github.com/Cyenoch/takten/tree/main/examples/afterglow) combines two 3D views with screen-space controls. Pixi owns presentation. Three renders the spatial views into linear targets on the same WebGL2 context or WebGPU device. The resolved colors return to the normal Pixi viewport, effects and UI passes. Mixed WebGPU frames submit at the actual boundaries between renderers. The single-submit optimization above applies to planar games.

Call `render.prepare(onProgress)` after loading the scene. The first half of progress covers Pixi. The second half compiles the spatial views and draws small offscreen color, transfer and selection passes. Preparation publishes neither a camera image nor a pick and advances no simulation time. A failed shader reports the backend, camera, pass and driver error through `PlatformError`. Wait for a complete displayed frame before requesting a screenshot.

`render.spatial.pick(view, x, y)` uses the last displayed sample of that camera, including a held texture. A hit carries the owning World and entity. A miss means uncovered pixels. An unavailable result identifies a missing device or picture. A superseded intent, seek, source replacement or invalidated entity makes a result stale. Revalidate at the input boundary before recording gameplay commands. There is at most one active readback and one waiting intent per camera.

The asset registry owns model sources. Instances own their animation state, and displayed samples and outstanding reads retain the resources they need. Replacing a model validates live selectors before publication. Device loss invalidates pictures and pending selections. Recovery recreates device resources from live assets and samples the current pose on the next draw. Closing the application scope releases the displays, scene, transfers and model loader. See the [shared-device checks](spatial-device.md) for measured host coverage.

## Cost per frame

The [single-frame diagnostic](../../render/README.md#numbers-and-parts-for-tools) reads WebGL2 or WebGPU counters around each 2D camera's compositor work. A shared batch contributes one draw per submission. `vertices` includes indices, instances and spare zero-area quads. Divide by three only for triangle lists. Held textures report `refreshed: false` and zero new work. The frame total also includes work outside the camera passes, such as inset backgrounds and screen layers.

`materialSwitches` counts transitions in shader identity or effective blend mode between consecutive recorded Pixi draws within a pass. Each pass starts fresh. Texture limits appear separately in `batchBreaks`. The [two-camera check](pixels/particleChecks.ts) compares the counters with the frame totals and reads pixels before and after ribbon cancellation.

The render audit estimates resident target bytes across camera outputs, compositor passes and the spatial device. A held camera still owns its output. Its pass and output share one resource key when it refreshes. The target budget includes directional and admitted local shadow attachments, all six faces of a point shadow, each filtered environment cube and the shared source cube with all mip levels. Imported image and bone textures count toward scene texture bytes. A converted input shared by materials counts once as a device target.

Each directional light reuses its shadow target across views and refits cascades before drawing each view. WebGL2 charges the color and depth attachments of a 2×1 or 2×2 atlas. Three cascades occupy three tiles of a four-tile atlas. WebGPU charges one depth layer per cascade. Four 1024×1024 cascades use 32 MiB on WebGL2 and 16 MiB on WebGPU. The renderer releases a shadow target at frame end when no view used it.

### Spatial residency and view costs

Pass a partial `residency` policy to `pixiRender`. Defaults allow 64 dormant actors, 8 MiB of estimated private data, 120 idle frames, two simultaneous model loads and 2 MiB of new model upload work per frame. A source stays loading while its images and geometry are staged. An indivisible image or geometry allocation larger than the allowance takes an otherwise empty upload frame. Preparation can warm the full scene before play. The allowance covers model admission. Frame diagnostics measure actual device uploads including other producers.

Demand from any camera keeps the actor resident. Hidden actors retain their private pose and skeleton without submitting draws. Eviction picks the oldest dormant actor, breaking ties by full entity ID and World. Reactivation samples the current animation clock. Destruction, source or scene replacement, and device loss retire the affected instances. Imported geometry, textures and materials live through the last source or pick reference. Shared surface and program bindings have zero idle allowance and retire at the end of the first frame without users.

Graph textures alias only across disjoint lifetimes with equal dimensions, resolution, format, sample count, usage, encoding, alpha convention, filtering, mip levels, layers and view dimension. Pixi supports single-sample and 4× color targets. Its render-target system binds the exact source, face or layer and mip. Each device owns its pool. A skipped target keeps its publication. Commands on one queue preserve read-before-write order. A pending pick holds separate coverage, and a failed refresh invalidates the affected output until a complete replacement is available.

The resource report separates depth, resolve and multisample bytes by view. The spatial diagnostic reports conversion, scratch, environment, mip and retired bytes. Mips are included in texture totals and retired versions in conversion totals. Compatible glTF color bindings share storage within a source revision while keeping their own sampler and UV transform. The per-view batch list reports capacity, live instances, submitted draws, buffer growth or shrink events, uploaded bytes and reasons for individual submission. Transparent runs are adjacent in the sorted order of each camera.

A scene of 1280 x 720 in which everything moves, on the tier `high`, in WebKit on an Apple M5 Pro with other programs running. CPU is the time of `app.frame`. GPU is the time of the render passes by their timestamps, without the copies in front of them and without what the browser adds. Every number is the mean of three runs of 300 frames (120 for the GPU), old and new code in turn; "before" is the code before instancing and the single submit. `lampwright` was played for 3,000 steps, the same game to the last state hash, two pairs of runs on WebGL2 and one on WebGPU; its CPU time is the whole frame with the game, and the difference is within the noise.

| Scene                                                  | WebGL2 draws | writes | CPU before → now | WebGPU draws | writes before → now | submits before → now | CPU before → now | GPU before → now |
| ------------------------------------------------------ | ------------ | ------ | ---------------- | ------------ | ------------------- | -------------------- | ---------------- | ---------------- |
| 4,000 sprites                                          | 1            | 1      | 2.1 → 2.1 ms     | 1            | 4 → 1               | 2 → 1                | 2.2 → 2.2 ms     | 0.5 → 0.3 ms     |
| and 2,000 particles and bloom                          | 13           | 1      | 2.5 → 2.5 ms     | 13           | 28 → 1              | 14 → 1               | 2.5 → 2.7 ms     | 0.9 → 0.8 ms     |
| that, 2,000 of the sprites with a shader               | 2,013 → 14   | 2      | 10.6 → 3.4 ms    | 2,013 → 14   | 2,028 → 1           | 14 → 1               | 12.2 → 3.1 ms    | 1.5 → 0.8 ms     |
| that, all with a shader                                | 4,012 → 13   | 1      | 17.8 → 3.1 ms    | 13           | error → 1           | error → 1            | error → 3.5 ms   | error → 0.8 ms   |
| that, every 8th with a shader, plain ones between      | 1,012        | 2      | 5.0 → 3.7 ms     | 1,012        | 528 → 1             | 14 → 1               | 7.1 → 4.8 ms     | 1.1 → 1.0 ms     |
| that, 2,000 with a shader and two image files in turn  | 2,013        | 2      | 10.9 → 5.9 ms    | 2,013        | 2,028 → 1           | 14 → 1               | 13.3 → 4.5 ms    | 1.3 → 1.0 ms     |
| 500 sprites, 32 lights with shadows, bloom             | 15           | 2      | 0.7 → 0.8 ms     | 15           | 34 → 1              | 16 → 1               | 1.1 → 1.0 ms     | 1.0 → 1.2 ms     |
| `examples/lampwright`, played by its bot (whole frame) | 22           | 4      | 1.8 → 1.8 ms     | 22           | 46 → 1              | 20 → 1               | 2.3 → 2.1 ms     | not measured     |

- **New GPU objects:** none in any frame of the first seven scenes, on both, before and now. In 1,608 frames in one room of `lampwright`, the same game each time, WebGL2 made an object in 1 frame. WebGPU did in 66 before the tables, with 60 bind groups, and in 15 now, with 8. 33 of the 60 were the same files in another order, and none of the 8 is: 3 have files that no table had together, and 5 the same files for another shader or sampler. The rest is 10 buffers and 1 texture, as before. The CPU time is the same with and without the tables.
- **WebGPU is not faster by itself.** With few draws it takes as much CPU time as WebGL2 or up to 0.6 ms more. With a thousand draws between plain sprites it takes 1.1 ms more. Our guess is the work around each pass and draw in JavaScript: an encoder, copies and a command buffer per pass, and checks of all bind groups per draw. Nobody has profiled it. It is faster only where WebGL2 has to move attributes for every run.
- **GPU time of WebGL2 is not in the table:** WebKit and the Chrome that Bun opens have no `EXT_disjoint_timer_query_webgl2`. WebGPU has `timestamp-query` in WebKit; only the checks ask for it, the engine does not. Differences of 0.3 ms between runs are normal.
- **Nobody has measured a phone, Firefox, or WebGPU in Chrome.** The Chrome that Bun opens has no WebGPU adapter.

`bun packages/backends/render-pixi/pixels/run.ts perf-work --perf [--webgpu]` measures this again, and `perf-first-use` the next table.

## The first time something is drawn

`render.prepare()` compiles what the world can need, and the start of a game waits for it: the batches with and without a flash, loaded custom shaders on sprites, lights if the game has `light2dPlugin`, and the post effects of every camera. An effect with `enabled: false` counts, so give a camera the bloom that comes with the boss and turn it on then. On WebGPU it uses `createRenderPipelineAsync`; Pixi alone makes every pipeline in the frame that needs it. WebGL2 links the programs.

Milliseconds until the GPU has drawn the first frame with it, with sources no cache had seen. Once the browser has cached a shader, all of this is shorter.

| First use of        | WebGL2 | after `prepare` | WebGPU | after `prepare` |
| ------------------- | ------ | --------------- | ------ | --------------- |
| a flash             | 0      | 1               | 170    | 10              |
| a custom shader     | 200    | 18              | 430    | 20              |
| a blend mode        | 9      | 9               | 1      | 3               |
| bloom               | 517    | 48              | 1,554  | 47              |
| colour and vignette | 188    | 30              | 404    | 24              |
| a light             | 344    | 50              | 809    | 43              |

- **`prepare` takes** 0.3 to 0.8 s on WebGL2 and 0.9 to 2.8 s on WebGPU the first time, with the same sources. The page stands still for at most 0.2 s at once, because it compiles one after the other; WebKit holds up the page although the calls return at once. All at once took as long and stopped the page for up to 3.2 s.
- **What is left** is the driver: WebGL2 finishes a shader when it is first drawn, and WebKit's WebGPU waits for the GPU process when a pass gets its first buffers.
- When the scene contains sprite normals, `prepare` compiles the surface variants for the loaded sprite shaders. Other shapes, blend modes, later combinations of camera effects and resources loaded after preparation can still incur first-use work. Call `prepare` again behind the loading screen of a new scene.

## Shader loops

- The lights search for shadows in a loop of 8 steps and blur in one of 16, and read the shadow map by computed coordinates. There is no array to index, so there is no check of array bounds to save. Written out instead of as loops, with the same reads and the same picture, 48 lights with soft shadows took 0.5 to 0.6 ms of GPU time instead of 0.8 in WebKit. It stays a loop: the shader is shorter, and only this one browser was measured.
- Batches choose one of 16 textures with a `switch`. WGSL has no arrays of textures without an extension, so this cannot be an index.

## Mini games

Their hosts have no DOM, so `src/miniGame.ts` gives Pixi a `DOMAdapter` from the platform when the platform is WeChat or Douyin:

- **Precision.** Pixi asks a new canvas for WebGL to learn what shaders can do, and writes `mediump` into its own shaders if it gets none. The platform's canvases have a 2D context already, so the answer comes from the game's context. Pixi does not get that context itself, because it ends those that it tests.
- **A lost context.** The canvas need not be an event target, so the platform watches the context, and Pixi learns that it is back.
- **`performance`**, which Pixi's garbage collector reads, is the platform's clock where the host has none. `navigator` is read while Pixi loads and comes from the build.
- Pixi's own `Text` and `Assets` do not work there. They ask for fonts, files or classes of the browser and throw an error that says so.

Spatial builds use WebGL2. They require `WeakRef` and `FinalizationRegistry` at module evaluation. The entry checks for both immediately after the UTF-8 prelude and names the host and feature on failure. Pixi and Three share the canvas and receive the same context events.

[`miniGameStart.test.ts`](../../tools/build/src/miniGameStart.test.ts) runs each release script in Bun's `node:vm` with simulated `wx` and `tt` hosts, with browser globals and runtime code generation disabled. It checks the module graph, the first draw, host image uploads, shader precision, frame cancellation and recovery when a frame sees a live context before the restoration event.

The 3D camera, box and 2D sprite fixture built with Bun 1.5.0 on macOS arm64 and Three 0.188.0 gave these sizes in bytes. Limits come from the build report.

| Target |   game.js | Main package | Main limit | Total limit |
| ------ | --------: | -----------: | ---------: | ----------: |
| WeChat | 2,171,637 |    2,172,026 |  4,194,304 |  31,457,280 |
| Douyin | 2,170,664 |    2,170,983 | 20,971,520 |  20,971,520 |

A separate run loaded a GLB with instanced and animated meshes through the host file and image APIs and observed a model texture upload on both targets. The simulated WebGL2 context records calls.

The official WeChat and Douyin simulators also ran a 3D skinned-model showcase with SDKs 3.18.1 and 4.33.0 respectively, displaying skinned models and portrait views and handling 3D picking. Mobile GPU precision and performance still need physical-device measurements.

## Limits

- About 2,000 things with a shader of their own per `render` on WebGPU: nine-slices, tilings, shapes and meshes with a custom shader, and large or repeating meshes. Pixi keeps the uniforms of all of them in one buffer of 65,535 numbers and throws "ubo batch got too big" beyond it. Sprites do not count.
- Two image files in turn, or plain sprites between those with a shader, end the instances. Put images of one effect on one atlas page and give them their own `zIndex` range.

## Pixi's own features

| Pixi has                                | Why it is not enough                                                                             |
| --------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Filters for effects of a sprite         | A render target and two passes for each sprite                                                   |
| `Mesh` with a `Shader`                  | One draw call and one uniform group for each; used for meshes                                    |
| `ParticleContainer` with its own shader | One texture source and no place in the draw order between other sprites; no flash or limits      |
| A `Batcher` of one's own                | Used for batches, but a custom shader per sprite still ends the batch and cannot have parameters |
| Submitting several `render`s together   | There is nothing for it: `GpuEncoderSystem.postrender` always submits                            |
| Compiling ahead                         | `prepare` of Pixi uploads textures and geometry. It makes no pipelines                           |

## Prefab portraits

`PixiRender.acquirePrefabPortrait(options)` (and standalone `renderPrefabPortrait` / `PrefabPortraitCache` in `src/prefabPortrait.ts`) renders a `CompiledPrefab` hierarchy offscreen into a cached, ref-counted `RenderTexture` exposed as a negative texture handle usable directly by `@takten/ui` `Image` nodes:

- **Framing & bounds:** Computes the combined world-space bounds of visible sprites (including `texture.trim`, optional `opaqueBounds`, `NineSlice`, `TilingSprite`, `SpriteOutline`, `Flash2D`, `Material`, and `Transform2D`/`Inherit2D` hierarchies) and shapes (`Primitive2D`, `Polygon2D`, `Line2D`, `Mesh2D`), fits (`"contain"` / `"cover"`), centers with optional `padding`, `flipX`/`flipY`, `background`/`backgroundAlpha`, and optional two-pass silhouette `outline`.
- **Cache & lifecycle:** Deduplicates structurally identical `(prefab, partId, overrides, options, assetVersions)` requests under a deterministic cache key, tracks per-handle ref-counts (`release()`), supports explicit invalidation (`invalidatePrefabPortrait`, `invalidatePrefabPortraitsFor`, `evictUnused`, `clear`), re-renders after WebGL/WebGPU context loss, and destroys all `RenderTexture`s on `dispose()`.
- **UI integration:** `createPrefabPortraitSource(pixiRender)` adapts `PixiRender` into the `PrefabPortraitSource` interface consumed by `PrefabPortrait` in `@takten/ui-kit`.
