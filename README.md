<p align="center">
  <img src="packages/tools/desktop/assets/takten.iconset/icon_256x256.png" width="96" alt="">
</p>

<h1 align="center">Takten</h1>

<p align="center">
  <strong>A deterministic TypeScript game engine and visual editor for 2D and 3D games.</strong><br>
  Build for the web, WeChat Mini Games, and Douyin Mini Games.
</p>

<p align="center">
  <a href="#quickstart">Quickstart</a> ·
  <a href="#3d-in-takten">3D</a> ·
  <a href="#examples">Examples</a> ·
  <a href="packages/tools/cli/README.md">CLI</a> ·
  <a href="docs/llms.txt">Reference</a>
</p>

![Lampwright paused in the Takten editor, with the entity tree in light mode, the Inspector in dark mode, and recorded movement on the timeline.](docs/images/editor.png)

> **Work in progress.** Takten is in active development. Public APIs, interfaces, and engine design may change at any time, including changes that require updates to game code or project files.

## Quickstart

Use [Bun](https://bun.sh) 1.5.0 or later to create a game with the [public alpha](CHANGELOG.md) and start the development server.

```sh
bunx takten@alpha new my-game
cd my-game
bunx takten@alpha dev
```

From any directory, run `bunx takten@alpha editor` to browse, import or create projects. Pass a project path to open it directly. On macOS and Linux (arm64 and x64), the CLI downloads the matching desktop shell on first launch and verifies it before each use. For the browser editor, run `bunx takten@alpha editor --web ./my-game` from the parent directory.

Open the URL printed in the terminal. Move the player with **WASD** or the **arrow keys**. Try changing `SPEED` in `src/main.ts` and move again.

Stop the server with **Ctrl+C**, then run any of these commands from `my-game`.

| Command                                | Result                                        |
| -------------------------------------- | --------------------------------------------- |
| `bunx takten@alpha editor .`           | Open the project in the desktop editor.       |
| `bunx takten@alpha check`              | Check types, scenes, assets, and build sizes. |
| `bunx takten@alpha build --target web` | Write a web build to `dist/web/`.             |

You can also use [the ECS on its own](packages/ecs/README.md#quick-start) with `bun add @takten/ecs@alpha` or `npm install @takten/ecs@alpha`.

## 3D in Takten

For rigid bodies, characters and collisions, run `bun run takten dev examples/physics3d --no-server`. The [physics plugin](packages/features/physics3d/README.md) runs the same fixed steps with a renderer or in a headless game. The [Rapier backend](packages/backends/physics3d-rapier/README.md) covers rollback costs and mini-game packaging.

[Foxfire](examples/spatial/README.md) follows a fox through a clearing. Tap the glowing stone to move the fox, or press its number. Both inputs record the same command for replay. An owl opens its wings as the fox runs. A second camera draws a live portrait of the [animated fox](examples/spatial/README.md#art).

![Foxfire after the first catch, with the fox on stone 2 and a gold firefly above stone 3.](docs/images/foxfire.png)

Run the game from the repository root.

```sh
bun install
bun run takten dev examples/spatial
```

To edit the clearing, run `bun run takten editor examples/spatial`, open `scenes/meadow.scene` and select **3D** in the viewport.

To add 3D to a game, register [`graphics3D()`](packages/features/graphics3d/README.md#registration) after `cameraPlugin` and before the renderer. Three.js draws the 3D views and PixiJS composites them with sprites and UI on one GPU device. A 2D build omits the 3D renderer and models registered through `@takten/media/models`.

- **Bring in a model.** Enable [`@takten/media/models`](packages/tools/media/README.md#taktenmediamodels), drop a self-contained GLB into the [3D viewport](packages/tools/editor/README.md#spatial-editing) and preview its animation clips.
- **Build and paint a prop.** Open `assets/head.voxel` in Assets. [Move one eye](examples/spatial/README.md#edit-one-eye), inspect the 12-triangle result in **Delivery**, then place it in the scene. The [CLI and MCP tools](packages/tools/cli/README.md#voxel-models-and-motion) can review the same change by part, color and budget.
- **Animate a model.** Open `owl.voxel` or `Fox.glb` and choose **Animate**. [Bind the wings or key a head turn](examples/spatial/README.md#animate-the-owl-and-fox), then use a [game clip](packages/features/animation/README.md#game-clips-for-3d-models) for events, layers and transitions.
- **Choose a target.** Use WebGL2 on the web and in WeChat and Douyin Mini Games. Browser WebGPU is opt-in. The native desktop example uses a 2D configuration.
- **Upgrade existing code.** Check `view.kind` before using 2D coordinates. Custom renderers declare `RenderApi.spatial`. See the [mixed-view migration guide](packages/render/README.md#migrating-to-mixed-views).

## How Takten works

- **Build a scene.** Place a prefab in the [editor](packages/tools/editor/README.md), then override its position or appearance for that instance. The editor, CLI, and MCP server use the same [editing commands](packages/commands/README.md).
- **Write the rules in TypeScript.** An entity is an ID. Components hold its data, and systems update matching entities at fixed time steps. Rendering, audio, and UI read the result between steps.
- **Replay a bug.** Record inputs and run them again with the same starting state and seed. [Replay](packages/replay/README.md) compares state hashes to find the first step where two runs disagree. [Rollback multiplayer](packages/net/README.md) uses the same ability to restore a snapshot and simulate forward.

## AI agents

`takten mcp` exposes your project over stdio so coding agents can inspect, edit, check, and playtest scenes through the same validated commands as the editor.

Add the server to your agent, replacing `/path/to/my-game` with your project directory (or omit it to use the current directory):

```sh
# Claude Code
claude mcp add my-game -- bunx takten@alpha mcp /path/to/my-game

# Codex
codex mcp add my-game -- bunx takten@alpha mcp /path/to/my-game
```

Or add it to any client that reads `mcpServers` JSON:

```json
{
  "mcpServers": {
    "my-game": {
      "command": "bunx",
      "args": ["takten@alpha", "mcp", "/path/to/my-game"]
    }
  }
}
```

| Workflow | Tools                                                                             | What they do                                                                                         |
| -------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Inspect  | `list`, `read`, `components`                                                      | Browse files, assets, component schemas, and presets without reading generated `.takten/` files.     |
| Edit     | `edit`, `save`                                                                    | Apply atomic editing commands (use `dryRun: true` to preview) and save unsaved documents.            |
| Verify   | `check`, `audit_render`, `run`, `screenshot`                                      | Run project checks, deterministic render audits, headless simulation, and static captures.           |
| Playtest | `run_start`, `run_frames`, `run_entities`, `run_picture`, `run_back`, `run_close` | Step the game with actions, keys, or taps; inspect components and frames; rewind to an earlier step. |
| Query    | `scene.bounds`, `camera.visible_entities`, `ui.layout_tree`, `physics.overlaps`   | Inspect world bounds, camera visibility, UI layout trees, and collider overlaps.                     |

Try this prompt on a new `my-game` project:

> Read `scenes/main.scene`, preview moving `player` to `x = 120` with `edit`, apply it, start a run with `run_start`, hold `move.right` for 30 frames, confirm `Transform2D.x` is `240`, rewind to step 0, and run `check`.

- **Live editor cooperation.** If the project is open in the editor, edits appear there as one unsaved agent undo step; otherwise they are written to disk. Run `save` before `run_start`, `run`, `screenshot`, `check`, or `audit_render` when edits are still unsaved.
- **Project docs for agents.** Run `bunx takten@alpha docs` inside your project to generate `.takten/docs/llms.txt` with your game's own components and commands. Built-in entries live in [docs/llms.txt](docs/llms.txt).
- **Inside this repo.** Use `bun run takten mcp examples/lampwright` instead of `bunx takten@alpha mcp`. See the [CLI and MCP guide](packages/tools/cli/README.md#editing-from-outside-the-editor) for full details and editing rules.

## Examples

To try Lampwright, run these commands from the repository root with Bun 1.5.0.

```sh
bun install
bun run takten editor examples/lampwright
```

In the editor window, press **Play**. Pause the game and scrub the timeline to inspect an earlier step.

| Project                                         | What to try                                                                                  |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------- |
| [Lampwright](examples/lampwright/README.md)     | Carry a flame through a cellar. Watch how walls cast shadows and enemies coordinate attacks. |
| [Tether](examples/tether/README.md)             | Swing a weight at another player. Play on one keyboard or over the network with rollback.    |
| [Mapmaker](examples/mapmaker/README.md)         | Press Space to generate another tilemap from a painted sample.                               |
| [Foxfire](examples/spatial/README.md)           | Chase fireflies with a 3D fox. Paint the owl, animate its wings and replay the hunt.         |
| [Sunshift](examples/physics3d/README.md)        | Push a crate onto a plate, cross the moving lift and fire a flare on the rooftop.            |
| [Device Check](examples/device-check/README.md) | Test input, audio, and rendering on phones and mini-game hosts.                              |

## Source ownership

In Lampwright, where would you change a lamp?

- **Every lamp** inherits a light range of `520` from the [lamp prefab](examples/lampwright/prefabs/lamp.prefab).
- **One lamp** gets its position from the [cellar scene](examples/lampwright/scenes/cellar.scene). Select `lamp-2` to see its overrides at `x = 2352`, `y = 344`.
- **Whether a lamp is lit** changes during play. The [room systems](examples/lampwright/src/rooms.ts) update the [Lamp component](examples/lampwright/src/components.ts). Stopping play leaves the prefab intact.

<details>
<summary>How defaults, variants, and overrides resolve</summary>

Every editable value has one authoritative source at each override level. Editor, CLI, MCP, and project scripts edit structured content through the same validated commands, and builds compile equivalent inputs for previews, tests, and shipped games.

| Author's intent                                                    | Authoritative input                                                      | How a change reaches the game                                                                             |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| Define a component, system, rule, transition or scene lifecycle    | TypeScript declarations and plugin composition                           | Register the definitions and run deterministic systems on the fixed step                                  |
| Design a screen or reusable UI behavior                            | TSX and its typed props                                                  | Mount via the screen or overlay host. Inspection can write supported static styles back to the TSX source |
| Place initial entities, assign parents or choose a prefab instance | `.scene` with stable IDs                                                 | Resolve the layout and compile to ECS data                                                                |
| Share a group of components or a subtree                           | `.prefab` and declared variants                                          | Resolve references. A preset supplies initial values when creating a free-form entity                     |
| Vary an occurrence                                                 | Explicit override on that instance or nested part                        | Revert reveals the next inherited value. Applying to a prefab is a reviewed shared edit                   |
| Tune repeated data or translate text                               | Typed CSV tables and message catalogs                                    | Consume generated bindings through the registered runtime services                                        |
| Author clips, cues, maps, paths, particles or other assets         | The owning module's document or source media                             | Use its registered data kind, validator and asset loader                                                  |
| Generate content                                                   | A reviewed one-time command result, or a generator with seed and options | Once materialized, editable content owns the result. A live generator owns its output until conversion    |
| Inspect a running game                                             | World, Arena and restorable services                                     | A sandbox edit becomes source only after explicit, eligible promotion                                     |
| Regenerate types, compiled documents or packed media               | The corresponding project inputs                                         | Regenerate derived outputs. Keep the authored inputs authoritative                                        |

**Defaults, variants, and overrides.** Values resolve in order: component defaults, base prefab, successive variant layers, then explicit instance or part overrides. References use stable IDs, and an explicit override keeps its intent even if a shared edit later matches its value. Cycles and contradictory assignments at the same level are rejected with a located error. Each property has one declared binding (for example, a table reference rather than a cached literal), and derived files under `.takten/` are regenerated from inputs instead of edited directly.

For example, set the range on one lamp to `600`, then change the prefab range to `560`. That lamp keeps its range of `600`. Revert its override to inherit `560`.

The [authoring registry](examples/lampwright/src/authoring.ts) marks `lit`, `glow`, and `energy` as runtime state. The [hero](examples/lampwright/src/hero.ts) can light a lamp and [enemies](examples/lampwright/src/foes.ts) can put it out.

</details>

## Ownership

Each capability belongs to one package. Extend its owner when adding behavior. See the [specification catalog](docs/specs/README.md) for expected behavior and the [contribution guide](CONTRIBUTING.md) for the change process.

<details>
<summary>Find the package that owns a capability</summary>

| Capability                                                                                                                                                                                                     | Owner                                                             |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Entities, components, relations, queries, Single-Arena snapshots, schedules                                                                                                                                    | `@takten/ecs`                                                     |
| Vectors, matrices, lerp/clamp, deterministic trig, RNG, general geometry (AABB, segments)                                                                                                                      | `@takten/math`                                                    |
| Hashing (content hashes, state hashes)                                                                                                                                                                         | `xxHash32Words` from `@takten/ecs`, re-exported by `@takten/math` |
| App, plugins, phases, step loop, contracts, capabilities, app states                                                                                                                                           | `@takten/core`                                                    |
| Transforms, hierarchy, world matrices                                                                                                                                                                          | `@takten/transform`                                               |
| Timers, lifetimes                                                                                                                                                                                              | `@takten/timer`                                                   |
| Platform I/O: canvases (on-screen and offscreen), clock, storage, lifecycle, fetching bytes/text/images, font and WASM loading, subpackages, text input sessions, audio contexts and streams, raw input events | `@takten/platform`                                                |
| Input actions and the per-step input byte layout                                                                                                                                                               | `@takten/input`                                                   |
| Asset handles of every kind (texture, sound, font, atlas, json) and loading status                                                                                                                             | `@takten/assets` (kinds register their loaders)                   |
| Drawing, layers, cameras, screen↔world, debug drawing, screenshots                                                                                                                                             | `@takten/render` (+ `@takten/camera`)                             |
| Authoring component registry (names, schemas, editor hints, migrations), documents, prefabs                                                                                                                    | `@takten/scene`                                                   |
| Every write to documents, undo/redo                                                                                                                                                                            | `@takten/commands`                                                |
| Recording, replay, divergence reports                                                                                                                                                                          | `@takten/replay`                                                  |
| Problem reports from players                                                                                                                                                                                   | `@takten/report`                                                  |
| Authoritative rooms and Effect HttpApi game servers                                                                                                                                                            | `@takten/server` (+ `@takten/api-client`)                         |
| The development relay for multiplayer                                                                                                                                                                          | `@takten/relay`                                                   |
| A server for cloud saves                                                                                                                                                                                       | `@takten/save-server`                                             |
| Logging: loggers, levels, redaction, record sinks, step indices in logs                                                                                                                                        | `@takten/log` (over LogTape)                                      |
| Collider queries (raycast, overlap)                                                                                                                                                                            | `@takten/physics2d`                                               |
| Grid pathfinding, flow fields                                                                                                                                                                                  | `@takten/navigation`                                              |
| Tweens and easing functions                                                                                                                                                                                    | `@takten/tween`                                                   |
| Sound playback                                                                                                                                                                                                 | `@takten/audio`                                                   |
| Sprites, frame animation, nine-slice, tiling, parallax                                                                                                                                                         | `@takten/sprite`                                                  |
| Polygons, lines, primitives, meshes, instanced meshes                                                                                                                                                          | `@takten/shapes`                                                  |
| Particles                                                                                                                                                                                                      | `@takten/particles`                                               |
| Text layout, measurement, fonts, rich text                                                                                                                                                                     | `@takten/text`                                                    |
| Signals and effects (reactive values outside the World)                                                                                                                                                        | `@takten/signals`                                                 |
| UI tree, flex/grid layout, themes, focus and seats                                                                                                                                                             | `@takten/ui`                                                      |
| Built-in UI controls: buttons, dialogs, tooltips, lists, touch controls                                                                                                                                        | `@takten/ui-kit`                                                  |
| Animation clips, state machines, skeletons, IK                                                                                                                                                                 | `@takten/animation`                                               |
| Lights, shadows, occluders                                                                                                                                                                                     | `@takten/light2d`                                                 |
| 3D drawables, surfaces, lights, environments and model playback                                                                                                                                                | `@takten/graphics3d`                                              |
| 3D rigid bodies, joints, controllers, collision events and physical queries                                                                                                                                    | `@takten/physics3d`                                               |
| Deterministic 3D solver, snapshots and WASM binding                                                                                                                                                            | `@takten/physics3d-rapier`                                        |
| Materials, render targets, post-processing settings                                                                                                                                                            | `@takten/render`                                                  |
| Curves as assets, path following                                                                                                                                                                               | `@takten/path`                                                    |
| Save slots, settings, save migrations                                                                                                                                                                          | `@takten/save`                                                    |
| Message catalogs, plurals, locale switching                                                                                                                                                                    | `@takten/i18n`                                                    |
| Typed CSV data tables, cross-table refs, schema codegen                                                                                                                                                        | `@takten/tables`                                                  |
| Project files (`takten.json`), builds, dev server, atlas packing, audits                                                                                                                                       | `@takten/build` (packing itself: `@takten/atlas`)                 |
| Tool plugins (`PluginHost`, `definePlugin`, `ScopedRegistry`), LSP, local Docker services                                                                                                                      | `@takten/tools-host`                                              |
| The `takten` CLI and MCP server                                                                                                                                                                                | `@takten/cli`                                                     |
| Voxel documents, palette edits, grid evaluation, selection, topology, surface generation and constrained fitting                                                                                               | `@takten/voxel`                                                   |
| Model import, rig and animation export, image encoding, font subsets, sound conversion, loudness and loop checks                                                                                               | `@takten/media`                                                   |
| Release archives, source lines of minified errors, preview and upload to mini-game hosts                                                                                                                       | `@takten/release`                                                 |
| The live edit session of a project: loading and saving documents, disk changes, conflicts, connecting clients                                                                                                  | `@takten/session`                                                 |
| Optional host services: login, privacy consent, share, ads, payment, leaderboards, updates, vibration, analytics, crash reports                                                                                | `@takten/platform-services`                                       |
| Tilesets, tilemaps, autotiling, map import                                                                                                                                                                     | `@takten/tilemap`                                                 |
| Behaviour trees, entity state machines, utility scoring, perception                                                                                                                                            | `@takten/ai`                                                      |
| Noise, point sets, generated layouts, constraint-based tiles                                                                                                                                                   | `@takten/procgen`                                                 |
| Multiplayer: transports, prediction, rollback, replication                                                                                                                                                     | `@takten/net`                                                     |
| Timings, draw calls, outlines and picking in a running game (development only)                                                                                                                                 | `@takten/debug`                                                   |
| Editor UI, viewport tools and panels, the editor's plugin API                                                                                                                                                  | `@takten/editor`                                                  |
| Desktop windows, menus and dialogs, desktop builds with Electrobun                                                                                                                                             | `@takten/desktop`                                                 |

</details>

<a name="layout"></a>
<details>
<summary>Repository structure and package names</summary>

```text
packages/
  ecs/         deterministic Single-Arena TypeScript ECS + optional @takten/ecs/effect adapter
  atlas/       sprite atlas packer, Bun build plugin, and optional PixiJS v8 adapter
  core/        App, plugins, fixed-step loop, contracts and backends, Time
  math/        deterministic math, RNG, Vec2, Mat2d, Affine3D
  platform/    canvas, clock, storage, lifecycle, raw input events; web / headless / wechat / douyin targets
  input/       action maps sampled into the Arena before each step
  assets/      asset handles, loading, caching
  log/         structured logging (LogTape), sinks, redaction
  signals/     reactive values for UI and localization
  render/      render contract (layers, cameras, textures)
  scene/       source documents, prefabs, overrides, canonical serialization, compile to ECS
  commands/    commands, transactions, undo/redo
  replay/      input recording, replay, per-step hash comparison
  report/      problem reports that replay to the failing step
  net/         multiplayer: transports, rollback, lockstep, state replication
  server/      standalone authoritative game server and bundled Effect HttpApi server
  api-client/  typed Effect HttpApi client over @takten/platform httpSend
  features/    one package per feature contract (transform, sprite, camera, graphics3d, physics2d, tilemap, ...)
  backends/    implementations of feature contracts (render-pixi, physics2d-box2d, physics2d-rapier, audio-*, ...)
  tools/       host, build, session, cli, editor, desktop, media, voxel, release, relay, save-server
examples/      device-check, lampwright, mapmaker, spatial, tether
docs/          generated component/command docs (llms.txt, commands/, components/) and the specification catalog (specs/)
openspec/      canonical specifications (specs/) and change proposals (changes/)
```

Package names are `@takten/<dir>`; features, backends, and tools drop the parent folder (`@takten/sprite`, `@takten/render-pixi`, `@takten/cli`), with `packages/tools/host` named `@takten/tools-host`.

</details>

<a name="rules"></a>
<details>
<summary>Simulation, platform, and testing conventions</summary>

- **ECS only.** Entities are ids, components are data, systems are logic. No node classes, no inheritance trees, no per-entity scripts.
- **Contracts and backends.** A feature exposes components, events and a service API (`Context.Service` from `effect`). A backend implements the service in a `Layer` and declares `Capabilities` via `b.provide(Service, { backend, capabilities, layer })`. Game code depends on the service key only (`app.get(Service)`). What depends on the device is decided when `buildApp(builder)` builds the layers inside an Effect `Scope`, never in `configure()` or `Plugin.build`: those also run in builds, without a device. If a backend layer resolves to `Layer.empty` (via `Layer.unwrap`), the service is not there: `app.tryGet` gives undefined, and `app.get` throws with the name of the plugin.
- **2D physics** runs on Box2D 3.2 (`packages/backends/physics2d-box2d`) by default: `physics2dPlugin({ backend: box2dPhysics2d() })`. A game can switch to Rapier (`packages/backends/physics2d-rapier`), or for now to the builtin (`packages/backends/physics2d-builtin`), which gets no new features and is removed once Box2D has run on real phones and in the mini game hosts. The README of Box2D lists where its results were the same so far, and what it does differently.
- **Determinism in simulation code** (anything in a `system`): no `Math.sin/cos/atan2/exp/log/pow/hypot` (use `@takten/math`), no wall clock, no `Math.random` (use `world.rng`), iteration order must not depend on object key or `Map` insertion order that differs between runs. State that must survive rollback lives in the Arena (components, binary/raw resources); anything else needs an `onRestore`.
- **Presentation is separate.** Renderers, audio and UI read the simulation in `app.frame` callbacks; they never write simulation components.
- **Effect for wiring, resources, I/O and tools; never in systems, per-step or per-frame code, or pure computation.** Where the line runs: [ECS Core & Determinism](openspec/specs/system-ecs-determinism/spec.md#requirement-scoped-backends-and-effect-boundaries). Enforced by `bun lint` and `.oxlintrc.json`.
- **No `cordis`, no `zod`.** Tool plugins (editor, dev server, CLI, build plugins) use `definePlugin` + `Context.Service` + `ScopedRegistry` from `@takten/tools-host` over Effect `Layer`/`Scope`; runtime and shared packages (`scene`, `commands`, `replay`) use `@takten/core` plugins. Validation uses Effect Schema. Enforced across the repository by `bun lint` and `.oxlintrc.json`.
- **No Bun APIs at runtime.** Runtime packages run on web, WeChat and Douyin mini games. Bun is only for `packages/tools/`, `packages/server/`, tests and builds.
- **Package or own code: whichever gives the better result and is easier to maintain.** Compare with stable, maintained packages before writing a module, and use one behind our contract if it wins. Own code is fine when it gives better results, is easier to maintain, or meets a need the packages do not (mini games, rollback, size). State the comparison in the package README.
- **Errors are explicit.** Throw with context (which entity, component, file, field); never swallow.
- **Log through `@takten/log`, never `console`.** `const log = logger("audio")`, with values as named properties, not built into the text. Packages only log; only the application configures. Per-entity logs in systems check `log.isEnabledFor(level)` first.
- **Presets, not node types.** Common component combinations ship as presets (built-in prefabs) for the editor's add menu; an entity created from one stays free-form. See [Authoring entries](#authoring-entries).
- **Tests guard observable behavior** (same seed gives same hash, a bad document is rejected with its path), not implementation details.

</details>

## Authoring entries

The [sprite package](packages/features/sprite/src/authoring.ts) shows how to expose components and presets to the editor. After changing an entry, run `bun run docs` to refresh the [reference](docs/llms.txt).

<details>
<summary>Register components, field hints, and presets with the editor</summary>

A package whose components may appear in scenes describes them to the editor in `src/authoring.ts`, exported as `@takten/<name>/authoring`. The main entry never imports it, so it stays out of games that do not ask for it.

```ts
// packages/features/sprite/src/authoring.ts
import { defineAuthoring, definePreset } from "@takten/scene";
import { Transform2D } from "@takten/transform";

import { NineSlice, Sprite, SpriteAnimation } from "./index";

export const authoring = defineAuthoring({
  components: [
    [
      Sprite,
      { fields: { texture: { asset: "texture", inSteps: false }, alpha: { min: 0, max: 1 } } },
    ],
    [SpriteAnimation, { fields: { sequence: { asset: "sequence", inSteps: false } } }],
    [NineSlice, { fields: { width: { min: 0, title: { en: "Width" }, group: "size" } } }],
  ],
  groups: { size: { en: "Size" } },
  presets: [
    definePreset({
      id: "sprite/nine-slice",
      title: { en: "Nine-Slice" },
      category: "sprites",
      components: [
        [Transform2D, {}],
        [Sprite, {}],
        [NineSlice, {}],
      ],
    }),
  ],
});
```

1. In `package.json`, add `"./authoring": { "types": "./src/authoring.ts", "default": "./src/authoring.ts" }` to `exports` and `@takten/scene` to `dependencies`.
2. Register what a person sets up. Leave out derived components and those that only code creates (`GlobalTransform2D`, `Tween`). List the names of those as `internal`, also when nothing else is left. A test in `@takten/commands` fails for a component that is in neither.
3. Hints: `asset` (kind) for handles, with `inSteps`: `true` if systems of the simulation read the file, so that no scene starts without it, `false` if it is only seen or heard; `enum` (name to number) for constants, `color: true` for 0xRRGGBB, `color: "alpha"` for 0xRRGGBBAA (documents store `"#rrggbb"` and `"#rrggbbaa"`), `angle: true` for radians, `step`, and `min` / `max` only for real limits, because documents outside them are rejected.
   `relations: [[JointA], [JointB, { optional: true }]]` lets documents set relations, and `needs: [JointA]` on a component makes a document without one an error; see [scene](packages/scene/README.md#relations).
4. Preset values are written as in documents: enum names, asset paths and `"#rrggbb"`. `children` adds entities parented to the new one. A preset cannot refer to entities.
5. A preset id is `<package>/<name>`. Categories are lower-case keys; use an existing one if it fits: `basic`, `sprites`, `shapes`, `text`, `particles`, `lights`, `cameras`, `physics`, `tilemaps`, `animation`, `navigation`, `audio`, `logic`. `groups` names a new one.
   `title` is the name people see, of a preset or a field; documents and commands only use the id or key. English is made from the key (`nine-slice` is "Nine slice"), so write `en` only where that is wrong. Fields with the same `group` stand together in the editor and the docs. Components and relations have a `title` too.
   More for the editor: `unit` after a number, a symbol ("px/s") or localized text (`{ en: "steps", "fr": "pas" }`), `advanced: true` for what is folded away until it is changed, `state: true` for what only systems write, `countOf: { field: "points", size: 2 }` for the number of items in a list, `enumTitles: { box: { en: "Box" } }` for the values of an `enum` (falling back to `VALUES` in `@takten/scene` when omitted; optional locale overrides such as `"zh-CN"` can be added as needed), and `onlyFor: { field: "shape", values: ["box"] }` for what has no effect otherwise. Take that from the code that reads the field, and leave it out for a switch like `active` that the game turns on while the field should be set before. Name the parts of a pair with a common beginning, "Anchor X" and "Anchor Y": the editor puts them on one line.
6. Once scenes exist, a changed field needs a new `version` and a migration. That includes turning a number into an enum.

   A number that is an index into a list the game defines is `names: "<list>"`, a mask over such a list `names: "<list>", bits: true`. Documents then store names (`"layer": "actors"`, `"mask": "enemies walls"`), so reordering the list in code changes no document. Use the list names that exist: `layer` (render layers, `Sprite.layer`, `Camera2D.layerMask`) and `bus` (audio buses); a package with a list of its own (physics layers, navigation layers, light occluder masks) names it after the package, e.g. `physics`.

A project has a `src/authoring.ts` too. It exports `registry`, built from the packages it uses plus its own components; only tools import it:

```ts
import { ComponentRegistry, defineAuthoring } from "@takten/scene";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as transform } from "@takten/transform/authoring";

import { Health } from "./components";
import { buses, layers } from "./setup";

const game = defineAuthoring({ components: [[Health, { fields: { max: { min: 1 } } }]] });

// The same values the game passes to its plugins.
export const registry: ComponentRegistry = new ComponentRegistry({
  names: { layer: layers.defs.map((l) => l.name), bus: buses },
}).use(transform, sprite, game);
```

A package with a JSON format of its own (tile sets, clips, particle effects, paths) provides a `DataKind` (usually made with `readerKind` from `@takten/commands`, in its `./authoring` entry), so that the editor opens and edits such files with the same undo as scenes; see "Data files" in [packages/commands/README.md](packages/commands/README.md). The project's `src/authoring.ts` exports the ones it uses as `dataKinds`, and extra commands as `commands`.

`bun test packages/commands` finds every authoring entry and creates each of its presets.

The pages in [docs](docs/llms.txt) come from these entries and the doc comments on components and fields. After a change, run `bun run docs` (`bun packages/commands/scripts/docs.ts`).

</details>

## Commands

```bash
bun run check                                            # typecheck + bun lint + format:check + docs:check
bun run test                                             # all package and example tests
bun run bench:engine                                     # engine workloads, including WebGL2 and WebGPU on macOS
bun packages/tools/cli/src/main.ts dev examples/lampwright
bun packages/tools/cli/src/main.ts editor examples/mapmaker
bun packages/tools/cli/src/main.ts check examples/lampwright
```

[Apache 2.0 license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Security](SECURITY.md)
