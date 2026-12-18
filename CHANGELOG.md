# Changelog

All notable changes to Takten are documented in this file.

Per-package changelogs and independent releases are automated by [release-please](https://github.com/googleapis/release-please) starting after `0.1.0-alpha.1`.

## [0.1.0-alpha.1] - 2026-12-18

Initial public alpha release of the Takten 2D-first deterministic TypeScript game engine and CLI toolchain (`57` packages: `takten` + `56` `@takten/*` packages).

### Highlights

- **Deterministic ECS Core (`@takten/ecs`, `@takten/core`, `@takten/math`)**: Single-Arena `ArrayBuffer` storage with `memcpy` snapshots, `SnapshotRing`, `xxHash32` state hashing, deterministic transcendental math (`@takten/math`), and Effect `4.2.0` service/layer wiring.
- **2D Features & Backends**: Transform hierarchy, sprites, tilemaps (dual-grid), 2D lighting/shaders (WebGL2/WebGPU), Box2D 3.2 WASM (`@takten/physics2d-box2d`) and deterministic Rapier (`@takten/physics2d-rapier`) physics, audio backends (Web Audio & mini-game), Canvas UI & UI Kit (`@takten/ui`, `@takten/ui-kit`), particles, animation, navigation, AI, procgen, save/persistence, tables, i18n, and rollback netcode (`@takten/net`).
- **Toolchain & Multi-Target Builds (`takten`, `@takten/cli`, `@takten/build`, `@takten/editor`, `@takten/release`)**: Zero-install project scaffolding (`blank`, `action-2d`, `fullstack-rpc`), deterministic simulation/replay checks, visual editor, TypeScript 7 LSP/content-mapper support, and builds targeting Web, WeChat Mini Game, and Douyin Mini Game.
- **Requirements**: Bun `>=1.4.5` for CLI/build/server tooling; compiled ESM `.js` + `.d.ts` distributions for runtime packages across Bun, Node.js, TypeScript (`NodeNext` & `Bundler`), and web bundlers.
