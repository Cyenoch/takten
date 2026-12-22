# Changelog

All notable changes to Takten are documented in this file.

Per-package changelogs and independent releases are automated by [release-please](https://github.com/googleapis/release-please) starting after `0.1.0-alpha.1`.

## 3D support

- Add [`@takten/graphics3d`](packages/features/graphics3d/README.md) to render models, primitives, lights and billboards alongside 2D sprites and UI. Three.js and PixiJS share a WebGL2 context or a WebGPU device.
- Import self-contained GLB assets with [`@takten/media/models`](packages/tools/media/README.md#taktenmediamodels), position them in the [editor](packages/tools/editor/README.md#spatial-editing) and blend two animation clips. [Foxfire](examples/spatial/README.md) demonstrates camera textures, picking and deterministic replay.
- **Breaking change** for code that consumes camera views or implements a renderer. Narrow `View` by `kind` and declare `RenderApi.spatial` in custom renderers. See the [migration guide](packages/render/README.md#migrating-to-mixed-views).

## [0.1.0-alpha.1] - 2026-12-18

Initial public alpha release of the Takten 2D-first deterministic TypeScript game engine and CLI toolchain (`57` packages: `takten` + `56` `@takten/*` packages).

### Highlights

- **Deterministic ECS Core (`@takten/ecs`, `@takten/core`, `@takten/math`)**: Single-Arena `ArrayBuffer` storage with `memcpy` snapshots, `SnapshotRing`, `xxHash32` state hashing, deterministic transcendental math (`@takten/math`), and Effect `4.2.0` service/layer wiring.
- **2D Features & Backends**: Transform hierarchy, sprites, tilemaps (dual-grid), 2D lighting/shaders (WebGL2/WebGPU), Box2D 3.2 WASM (`@takten/physics2d-box2d`) and deterministic Rapier (`@takten/physics2d-rapier`) physics, audio backends (Web Audio & mini-game), Canvas UI & UI Kit (`@takten/ui`, `@takten/ui-kit`), particles, animation, navigation, AI, procgen, save/persistence, tables, i18n, and rollback netcode (`@takten/net`).
- **Toolchain & Multi-Target Builds (`takten`, `@takten/cli`, `@takten/build`, `@takten/editor`, `@takten/release`)**: Zero-install project scaffolding (`blank`, `action-2d`, `fullstack-rpc`), deterministic simulation/replay checks, visual editor, TypeScript 7 LSP/content-mapper support, and builds targeting Web, WeChat Mini Game, and Douyin Mini Game.
- **Requirements**: Bun `>=1.4.5` for CLI/build/server tooling; compiled ESM `.js` + `.d.ts` distributions for runtime packages across Bun, Node.js, TypeScript (`NodeNext` & `Bundler`), and web bundlers.
