# @takten/build

Builds, serves, runs, tests, and audits Takten projects.

## Public Entrypoints

| Entrypoint                                                                                                                                                                                                 | Purpose                                                                                                                                                                                                                                                                          |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@takten/build`                                                                                                                                                                                            | Tool host build/asset/audit plugins (`buildTools`), bundling, dev server, and headless runners.                                                                                                                                                                                  |
| `@takten/build/bakes`                                                                                                                                                                                      | Project script cache, navigation bakes and input fingerprints for Bun. See [Project bakes](#project-bakes).                                                                                                                                                                      |
| `@takten/build/play`                                                                                                                                                                                       | Browser/WebView playtest and screenshot scenario API (`PlayedGame`, `defineScreenshotScenario`, `openPlayHost`, `takeScreenshot`, `captureScreenshot`, `loadScreenshotScenario`, `resolveScreenshotOutPath`). Mapped into consuming project tsconfigs (`.takten/tsconfig.json`). |
| `@takten/build/testing`                                                                                                                                                                                    | In-process headless test runner (`createTestGame`, `GameRun`) for `bun test`. Mapped into consuming project tsconfigs.                                                                                                                                                           |
| `@takten/build/tsx-preload`                                                                                                                                                                                | Bun runtime/test preload registering Takten's compile-time TSX auto-reactive transform for `bun test`. Mapped into consuming project tsconfigs.                                                                                                                                  |
| `@takten/build/runtime`                                                                                                                                                                                    | Game runtime app bootstrap (`createGameApp`, `startGame`).                                                                                                                                                                                                                       |
| `@takten/build/atlas`, `@takten/build/audit`, `@takten/build/images`, `@takten/build/messages`, `@takten/build/navigation`, `@takten/build/overrides`, `@takten/build/subpackages`, `@takten/build/tables` | Built-in project build/audit plugins configured in `takten.json`.                                                                                                                                                                                                                |
| `@takten/build/content`                                                                                                                                                                                    | Content-hash helper for generated run metadata.                                                                                                                                                                                                                                  |

## Web game frame

Set `"targets": { "web": { "fit": "contain" } }` in `takten.json` to center the game at the aspect ratio of `viewSize` (default 1280 × 720) in development, Web and Cloudflare builds. The camera, screen UI and pointers share that frame. Black bars absorb the extra space. The default `fill` uses the entire window.

On a touch screen, a contained landscape or portrait game pauses and asks the player to rotate when the viewport faces the other way. Returning to the matching orientation resumes the same session once the tab is visible. For WeChat and Douyin set the project’s `orientation` to match the frame.

Set `"minimumViewport": { "width": 960, "height": 540 }` under `targets.web` to wait for that much usable game space in CSS pixels before loading the game. Black bars and unsafe insets are excluded. The page asks players to enlarge the window, rotate the device or open the game on a computer. The copy action keeps the page origin and path and omits the query and fragment.

The size check runs once on Web development, release and Cloudflare pages. With this option, a fine or hovering pointer lets a touch laptop play in either orientation. Development captures and paired room tests use the sizes chosen by the tools.

## Project snapshots

`captureBuildInputs(root, select)` in `@takten/build` returns a private project host and a receipt in the caller's Effect `Scope`. Supply the authenticated session snapshot as an effect, or omit `select` to capture saved files. Capture verifies the input paths and bytes around selection, applies accepted text and deletions, and keeps generated files and lazy asset reads in that scope. The receipt carries `source`, `revision`, `codeHash`, `contentHash` and `assetHash`.

`openPlayHost(dir)` captures saved inputs. Keep the scope open until the final frame, picture or query. Release builds use `savedBuildInputs(project)` and verify the staged build against the captured inputs before publishing.

Disk sessions resolve authoring modules with isolated imports. Importers can refresh pictures, clips and caches in a temporary copy while CLI and MCP inspect the saved files. Collision previews report the complete candidate and any output limits it exceeds. Acceptance and publication enforce those limits. Run `takten types` to refresh imported assets and generated modules in the project.

Before publishing development modules, the build compares the compiled scene and prefab paths and their input bytes with the current project. A new path invalidates a pending generation even if its bytes match an existing file. Platform override directories supply replacements for logical assets and stay outside the development document list.

## Project bakes

Bun scripts and tests can import `cachedBake` and `bakeFingerprint` from `@takten/build/bakes`. Give each producer and output layout a distinct name. List every source and generator file, including dependencies, and pass any in-memory parameters or binary views in a stable order. For directory inputs, enumerate the current files on every run. The fingerprint covers each view's type and byte range.

```ts
const { outputs, hit } = await cachedBake(
  root,
  { name: "terrain", files: ["scripts/terrain.ts"], inputs: [JSON.stringify(options), heights] },
  () => renderTerrain(options, heights),
);
```

The producer returns a record of `Uint8Array` outputs, optionally as a promise. Publish those bytes to the project's asset paths on either a hit or a miss. Clearing `.takten/cache/bakes` forces fresh computation.

For engine dependencies, add the paths returned by `engineSourceInputs([Bun.resolveSync("@takten/math", import.meta.dir)])` from `@takten/build/bakes` to `files`. It follows runtime imports through relative modules and Takten packages. Include third-party versions, binary assets and other inputs separately.

Use `await cachedDocumentMaps3D(root, recipes, documents, registry)` for navigation in project scripts. The optional fifth argument receives `(mapName, hit)` for each map. The build shares these records across generated types, tests, client and server targets. A map key covers the selected collision shapes and geometry, world transforms, navigation rules, compiler sources and dependency versions. Browser tools use the synchronous `@takten/build/navigation3d` entry.

When a script stages a temporary project for screenshots, use `yield* openPlayHost(stagingDir, { bakeRoot: root })` from `@takten/build/play` to share the original project's navigation cache. Pass the exact directory containing the original `takten.json`. Play reads the staged project and writes generated modules in its private snapshot. By default, the project containing `stagingDir` owns the cache.

## Visual effect delivery

The build selects whole `.vfx.json` paths from each target's bundled code. Play uses Web imports, and headless runs use headless imports. A selected effect loads before step 0 when its entire dependency chain is in the main package. This includes particle children, textures, curves, gradients and models. Export named recipes as `particleEffects` from `src/authoring.ts` and pass the same definitions to `particlesPlugin({ platform, effects: particleEffects })`. Register `visualEffectsPlugin({ platform })` to load compositions.

For paths computed at runtime, export the exact set of logical paths as `includedEffects` from the game entry. The build packages those effects and their dependencies for that target. The game controls when they load. Use a platform-specific import or `import.meta.env.PLATFORM` to choose different sets per target.

```ts
export const includedEffects = ["fx/spark.vfx.json", "fx/smoke.vfx.json"];
```

For a declared effect or any effect with dependencies in a subpackage, first load the required packages, then wait for the composition before playing it.

```ts
yield * platform.loadSubpackage("bonus");
const handle = assets.asset("vfx", `fx/${name}.vfx.json`);
yield * assets.whenLoaded([handle]);
```

Particle program layers reference local definitions or a shared `.vfxlib.json` by stable ID. The build checks each quality tier and device selected by the renderer, including explicit WebGL2 fallback. A compute layer can declare a CPU `fallback` and `computeTiers`. Missing bindings and unavailable operations fail before publication. Releases store register instructions, source locations and binding requirements for the selected profiles. Shared emitter libraries store each distinct program once. Referenced expressions are compiled into their consumers. Playback binds the selected programs and curves. Development and preview accept source graphs through the same compiler.

For a single noninteractive spatial layer or an isolated subject contribution declared in `bakeable`, a `.vfx.json` billboard binds the reviewed generation's project-relative file, SHA-256, source, pitch and orthographic height to the atlas frame regions. Set `portableOnly` when the compute profile supplies the live contribution. The build checks the selected target's input digests, camera, timing, pivot, live interactions, frame table and PNG bytes. Re-export and review after changing an input.

The game receives the original PNG pages and frame regions. The build keeps the verified orthographic height as the square frame's `worldSize` and strips the review metadata. `takten build --json` reports `effectPages` with owners, output placement, encoded bytes, decoded RGBA8 bytes and the number of pixels sampled into the spatial renderer's linear cache.

## Spatial builds and model files

Register `graphics3D()` before the renderer on each client that draws 3D. The build reads the selected Render provider's capabilities during configuration. A WebGL2 game includes Three's WebGL renderer. Choosing `backend: "webgpu"` on the web additionally includes the WebGPU modules.

For desktop games use the native renderer and audio provider in the native entry. The CLI includes both providers. The platform host and SDL3 are shared libraries. Install the SDL3 development package, check out the engine revision matching the CLI release and run `cargo build --release --locked --manifest-path packages/native-host/Cargo.toml` from that checkout. For an installed CLI, set `TAKTEN_NATIVE_HOST_LIB` to the absolute path of the built library in `packages/native-host/target/release` and `TAKTEN_NATIVE_SDL3_LIB` to the SDL3 runtime library. Run `takten build <game> --target native` on the target platform. The build copies the libraries alongside the executable and records their hashes in `native.json`.

Spatial web builds use Pixi's static shader and buffer bindings so the same entry runs in a desktop WebView with a strict Content Security Policy. Mini games use these bindings for all configurations.

With `@takten/media/models` enabled, the logical path `models/actor.glb` loads a descriptor. Its resource paths have the form `models/actor.glb.parts/<revision>/0.bin` or `models/actor.glb.parts/<revision>/1.png`. Read the paths from the descriptor through Platform. Only the source appears in asset discovery. Generated images bypass atlas packing and image conversion. A 2D client build omits the model importer's assets.

To ship an imported WASM in a dedicated local package, add this plugin to `takten.json` under `plugins`.

```json
{
  "use": "@takten/build/subpackages",
  "config": {
    "wasm": {
      "wechat": { "physics": ["wasm/rapier_wasm3d_bg.wasm"] },
      "douyin": { "physics": ["wasm/rapier_wasm3d_bg.wasm"] }
    }
  }
}
```

Each key is `wasm/` followed by the exact imported filename. Use a separate package name from code, assets and remote packages. Each target must use every module assigned to it. Unassigned imports ship in the main package. The first `platform.loadWasm` waits for its package, and concurrent calls share the download. Douyin adds the Brotli suffix during publication. Set `config.budgets.physics` for a warning or `config.limits.physics` for a hard limit in bytes.

WeChat and Douyin builds compress large, repetitive main-package scene, prefab and navigation data when the savings cover the decoder. The generated module restores the snapshot before `configure`. Scenes assigned to subpackages load through their own packages.

The WeChat package reader treats a directory containing a dot as a file. For local WeChat assets with such a directory, the published file table maps the logical key to `packed/<directory hash>/<file>` inside the original package. The descriptor and subpackage lookup use the logical keys on every target.

The media cache in `.takten/cache/media` keys conversions by source bytes, importer options and tool version. A changed source selects a new generation. Development routes resolve each request against its source and reject stale keys. Editor Play captures the descriptor and resource versions together. A successful release replaces the output folder, removing superseded generations.

Assign the source to a subpackage and await `platform.loadSubpackage(name)` before reading it. Every resource inherits that package, including remote delivery. The importer's output size includes the descriptor and its resources. Build reports attribute each file to the logical source and count local files against their package and total limits.

### Spatial level index

When a presentation model declares a base, `@project/presentation` exports `spatialIndex`. Version 1 records the target and revision, a `resources` table keyed by logical path and a `placements` list in scene and part order. Each resource entry counts its descriptor and private buffers once in bytes before package compression. `subpackage` is null for the main package. Each placement names its occurrence, chunk, optional zone, material and scene selection, required base, exact source and distance and pixel limits. Its world bounds include the eight transformed corners of both local boxes. The certificate records triangle counts, materials and the verified two-way upper bound in meters.

To preserve a doorway in a rigid wall, name the wall part on its `Interior3D` face and attach an `Opening3D` to that face. Both delivered meshes must leave the opening clear along its local normal. Frame edges may touch the aperture. A shared wall is checked from both rooms. A larger geometric error allowance cannot authorize closing the opening. The wall and both room transforms form part of the verification inputs. Editing the base updates the index independently of collision and navigation.

### Declared preparation sets

Export `preparationSets` from `src/authoring.ts`. Names become literal keys in `@project/presentation`. Each set selects complete model, slot, particle and mixer recipes independently of scene visibility. Share the particle recipe with `spatialParticles` and the sound options with `audioPlugin`.

```ts
import type { PreparationSets } from "@takten/build";
import { leaves, chime } from "./effects";

export const preparationSets = {
  arrival: {
    models: [{ id: "arch", path: "arch.glb", passes: ["color", "shadow", "pick"] }],
    materials: [
      {
        id: "canopy",
        path: "trees.glb",
        scene: "Bank",
        slot: "Leaves",
        alphaMode: "mask",
        texture: "leaf.png",
        shader: "src/shaders/leaf.shader.wgsl",
        uniforms: { gap: 0.1 },
        projection: "orthographic",
        samples: 1,
        passes: ["color", "shadow", "pick"],
      },
    ],
    particles: [{ id: "fall", path: "leaves", recipe: leaves, passes: ["color"] }],
    sounds: [{ path: "chime.mp3", ...chime }],
    alternatives: {
      wechat: {
        reason: "Use the baked canopy on the compact profile",
        models: [{ id: "grove", path: "grove.glb", passes: ["color"], samples: 1 }],
        sounds: ["bell.mp3"],
      },
    },
  },
} as const satisfies PreparationSets;
```

Each alternative replaces the entire set for that target and records its reason. The generated entry lists the selected target, revision, passes, clip pools and each resource's package, files and bytes. The build checks scene selectors, slot inputs, rigid mesh outputs and the installed mixer and particle configurations. It resolves `others` on each sound or explicit layer. A layered cue uses its name as a handle and loads only its layers. A planar entry that never imports the generated sets omits their private assets.

Import `prepareVariants` from `@project/presentation` and use `const lease = yield* prepareVariants(app, "arrival")` inside the Effect scope that owns the resources. Keep the scope open through use. `lease.inspect()` returns the current evidence or a terminal invalidation reason. Reacquire after a source, device, quality or output change. Failure closes partially acquired leases and identifies the set and affected variant. The [Pixi rendering guide](../../backends/render-pixi/README.md#mixed-2d-and-3d-frames) describes device qualification.

## `@takten/build/play`

Use `@takten/build/play` in project tests and screenshot scenarios to launch a real renderer WebView, drive deterministic inputs (`actions`, `keys`, `keyEvents`, `pointer`, `tap`, `uiFocus`, `uiClick`), wait conditionally (`waitUntil`, `waitForText`, `waitForFocus`, `waitForScene`), inspect entities/UI trees, and capture PNG screenshots (`shot`, `picture`):

```ts
import { defineScreenshotScenario } from "@takten/build/play";

export default defineScreenshotScenario(async (game) => {
  await game.waitForText("Play");
  await game.uiClick({ focusId: "play-button" });
  await game.waitForScene("arena");
  await game.frames({ actions: { "move.right": true } }, 30);
  await game.shot("arena.png");
});
```

Or run `PlayedGame` directly inside an Effect `Scope`:

```ts
import { openPlayHost, PlayedGame } from "@takten/build/play";
import { Effect } from "effect";

const png = await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* openPlayHost(import.meta.dir);
      const { game } = yield* PlayedGame.open(host, { width: 1280, height: 720 });
      yield* Effect.tryPromise(() => game.waitForText("Play"));
      yield* Effect.tryPromise(() => game.uiClick({ focusId: "play-button" }));
      yield* Effect.tryPromise(() => game.waitForScene("arena"));
      return yield* Effect.tryPromise(() => game.picture());
    }),
  ),
);
```

Closing the Effect `Scope` releases the WebView, ephemeral HTTP server, and project host even if a step or capture fails.

### Export a spatial sequence

```ts
import { exportMovie, openPlayHost } from "@takten/build/play";
import { Effect } from "effect";

const movie = await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* openPlayHost(import.meta.dir);
      return yield* exportMovie(host, {
        file: "assets/sequences/intro.timeline.json",
        out: "intro.mp4",
      });
    }),
  ),
);
```

Use an existing snapshot host to export a frozen editor revision. The movie starts the scene declared by the sequence. Bind the sequence and its current simulation step through `Animations.bindSpatialSequence` and use the Web Audio backend. A changed binding or a mismatched step fails the export.

`MOVIE_DEFAULTS` is also available from the browser entry point `@takten/build/runtime`. `MOVIE_DEFAULTS.fps(stepRate)` limits the default frame rate to the lower of 30 fps and the sequence clock. Picture `i` displays step `floor(i * stepRate / fps)`. All intervening steps present and play sounds in the same run. The soundtrack covers the full final picture interval. The optional `progress` callback reports preparation, completed pictures, encoding and verification. Interrupt the Effect to cancel and release the WebView and encoder.

The host needs `ffmpeg` with libx264 and AAC, and `ffprobe`. The verified file is installed at a new destination. The result includes the launch, camera and hash evidence for each picture, and source positions in samples at 48 kHz.

## `@takten/build/tsx-preload`

Add `@takten/build/tsx-preload` to `[test]` in `bunfig.toml` so `bun test` runs `.tsx`/`.jsx` UI views with the same compile-time auto-reactive tracking used by `takten dev` and `takten build`:

```toml
[test]
preload = ["@takten/build/tsx-preload"]
```

Or pass it on the command line via `bun test --preload @takten/build/tsx-preload`. New projects created with `takten new` include this `bunfig.toml` configuration automatically.

## Component Auto-Discovery

`@takten/build` scans project `src/**/*.{ts,tsx}` (excluding tests, `.d.ts`, `node_modules`, `dist`, and `.takten/`) with `@babel/parser` to discover exported `defineComponent(...)` and `defineTag(...)` declarations and their inline `authoring` metadata. Projects can omit `src/authoring.ts` completely, or keep a legacy `src/authoring.ts` alongside discovered components (merged cleanly, rejecting only distinct conflicting definitions sharing the same component name). Discovered component source files are tracked by type freshness (`detectStaleTypes`).
