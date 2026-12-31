# Agent Guide

**Takten** is a 2D-first, deterministic TypeScript game engine and editor toolchain built on `@takten/ecs`. Before starting work, read [README.md](README.md), then read `docs/llms.txt` (index of components and edit commands) and the relevant specs in the [Takten specification catalog](docs/specs/README.md).

`CLAUDE.md` and `GEMINI.md` are symlinks to this file; edit this file only.

## Hard Constraints

- **Game UI.** For player-facing HUDs, menus, dialogs and touch controls, use Takten TSX on the canvas with `@takten/ui` and `@takten/ui-kit`. Follow the [working example](packages/tools/cli/templates/game-ui.md) for mounting, input and verification. Keep HTML and React DOM in web hosts, the editor and admin tools.
- **WIP and breaking changes.** Takten has no external users yet. Public APIs, interfaces, and engine design may change at any time. Choose the cleanest design for current requirements. Migrate affected games, examples, project files, and tools in the same change. Remove superseded paths. Never add compatibility glue, compromise the architecture, or carry legacy behavior solely to keep older games working.
- **ECS only.** Entities are IDs, components are plain data, and systems hold logic; no node classes, no inheritance trees, and no per-entity scripts. Preset combinations are provided via `definePreset` from `@takten/scene`, and created entities remain free-form.
- **Contracts separate from backends.** Feature packages (`packages/features/*`) expose components, events, and Effect `Context.Service` contracts; backend packages (`packages/backends/*`) implement services in a `Layer` and declare capabilities via `b.provide(Service, { backend, capabilities, layer })`. Game code depends only on service identifiers (`app.get(Service)`). Any logic requiring real-device/host initialization must execute inside the Effect `Scope` of `buildApp(builder)`, never inside `configure()` or `Plugin.build` (builds and audits run those without a device).
- **Two runtime targets strictly separated.**
  - **Editor and tools (`packages/tools/*`)**: Primary target is Electrobun (Bun main process + native window), with browser secondary. Only `packages/tools/desktop` is allowed to import `electrobun`; never use Electrobun's built-in `Updater` or `Insights`, import events from `electrobun/main/events`, and keep RPC within the [native shell and project trust requirements](openspec/specs/module-editor-launcher/spec.md#requirement-native-shell-and-project-trust). The editor viewport defaults to PixiJS + WebGL2; native WebGPU must first satisfy the [native WebGPU adoption gate](openspec/specs/system-rendering-shaders/spec.md#requirement-native-webgpu-adoption-gate). Before writing Electrobun code, load the `electrobun` skill and check the installed source.
  - **Games built with Takten (runtime packages and `examples/*`)**: Primary targets are Web, WeChat Mini Game, and Douyin Mini Game, with Electrobun-based desktop executables secondary. Runtime packages must never depend on Bun APIs, `node:*`, or Electrobun-only capabilities, enforced by `tsconfig.games.json` (`ES2022`, `types: []`).
- **2D physics backends.** Defaults to Box2D 3.2 (`packages/backends/physics2d-box2d`); games may switch to Rapier (`packages/backends/physics2d-rapier`) as needed. The built-in backend (`physics2d-builtin`) receives no new features.
- **Bitwise-deterministic simulation.** Systems and simulation paths advance in fixed `step` increments: never call native `Math.sin/cos/tan/asin/acos/atan/atan2/sinh/cosh/tanh/exp/expm1/log/log1p/log2/log10/pow/hypot/cbrt` (always use `@takten/math`), never read wall-clock time, never use `Math.random` (randomness must come only from a seed: `world.rng` or `@takten/math` RNG), and iteration order must not depend on object keys or `Map` insertion order that varies across runs. State that must survive rollback must live in the Arena (components or binary/raw assets) or implement `onRestore`. Presentation layers (rendering, audio, UI) only read simulation state inside `app.frame` callbacks and never mutate simulation components.
- **Mobile WebGL2 half-precision guard.** Mobile devices (especially iOS WeChat ANGLE-Metal) strictly execute `mediump` as `fp16` (`length()`/`dot()` overflows to `+Inf`/`NaN` past `255.94 px`). All custom fragment shaders **must** explicitly write `precision highp float;` at the top (or immediately after `#version 300 es\n` with no preceding blank line).
- **Effect (`4.2.0` pinned) boundaries.** Use Effect everywhere outside hot paths and synchronous pure computation (services and `Layer`, typed errors, `Scope` resource cleanup, structured concurrency and interruption, `Schema`, `Config`, `Schedule`, `Stream`/`Queue`/`PubSub`, `TestClock`, etc.). Never import `effect` in per-step simulation, ECS queries and storage, per-frame render/physics paths, or synchronous pure computation without I/O, resources, or concurrency; never use Effect's `Clock`/`Random` in simulation. `Effect.run*` and `ManagedRuntime.make` are allowed only in game/tool entry points and test helpers (see the [Effect boundary requirements](openspec/specs/system-ecs-determinism/spec.md#requirement-scoped-backends-and-effect-boundaries), enforced by `bun lint` and `.oxlintrc.json`). Before writing Effect code, read `node_modules/effect/AGENTS.md` in full and load the `effect` skill; look up unfamiliar APIs in `node_modules/effect/src` rather than relying on v3 training memory.
- **No `zod`, no `cordis`.** Repository code must never import `zod` (use Effect Schema for validation and data formats; `@takten/scene` document validation uses validators derived from component definitions and editor hints) or `cordis` / `@cordisjs/*` (tool plugins use `definePlugin` + `Context.Service` + `ScopedRegistry` from `@takten/tools-host`). Game source code must never directly import `.takten/tables.data.ts` / `@project/tables.data` (read through `app.get(Tables)` and `@project/tables`).
- **Single capability ownership.** Each capability has exactly one owning package under `packages/` (see [README.md](README.md#ownership)). Add new capabilities to the owning package rather than duplicating them elsewhere.
- **Explicit failures and structured logging.** Place validation at trust boundaries, fail explicitly with contextual location details (entity, component, file, field), and never swallow errors with catch-all handlers. Runtime packages log structured entries through `@takten/log`; `console.*` is forbidden.
- **Test observable behavior only.** Tests should only guard observable behavior contracts (e.g., "same seed yields identical state hash", "invalid scene document returns accurate path error"), not implementation details.

- **Server data access.** Follow the [server query and migration conventions](packages/server/README.md#typed-server-queries-with-drizzle). Keep Drizzle schemas and builders server-only. Prefer typed projections for application queries. Use the existing Effect SQL layer and Takten migration history. Use single-statement conditional writes or native batches on D1. Keep portable request schemas independent of storage.

## OpenSpec Workflow

For engine feature or architecture changes, propose under `openspec/changes/`, write spec deltas, design and tasks, then apply the change. Run `openspec validate --all --strict --no-interactive` and archive the change through OpenSpec after review.

## Commands

```bash
bun run check                              # Required before commit: full typecheck + bun lint + bun fmt --check + docs:check
bun run test [paths]                       # Full suite; runs the editor partition from its own dir (React JSX, not @takten/ui)
bun run typecheck                          # Covers root, atlas, ecs, ecs/effect-check, games, editor, desktop tsconfigs
bun run lint                               # bun lint --no-script --deny-warnings .
bun run format                             # bun fmt
bun run docs                               # Regenerate docs/{commands,components,llms.txt} from authoring and command definitions
bun run docs:check                         # Verify generated component and command docs are up to date
bun packages/tools/cli/src/main.ts <cmd>   # Run takten CLI (new / dev / editor / build / check / types / run / docs / mcp / services ...)
```

Dependency versions must be pinned exactly (no `^` or `~`); add new dependencies with `bun add <pkg>@<version> --exact`.

`pixi.js`, `@pixi/3d`, `three` and `@types/three` are exempt from the 24-hour release waiting period. Review their changelogs and pin exact versions for each upgrade.

## Skills

Project-level skills live in `.agents/skills/` (read directly by Codex and Antigravity), with relative symlinks under `.claude/skills/`, and sources tracked in `skills-lock.json`.

- Install: `npx skills add <owner/repo> -s <skill> -a claude-code -a codex -a antigravity -y`
- Restore from lockfile: `npx skills install`
- Install commands inside skill docs are examples only; new project dependencies must still follow exact-pinning and no-`zod`/no-`cordis` rules.
