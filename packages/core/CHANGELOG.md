# Changelog

## [0.1.0-alpha.9](https://github.com/Cyenoch/takten/compare/@takten/core@0.1.0-alpha.8...@takten/core@0.1.0-alpha.9) (2026-12-31)


### Features

* **render:** integrate spatial lighting, streaming and per-view rendering ([f81418a](https://github.com/Cyenoch/takten/commit/f81418acfeda2cd07a1265d0201ba01d6a5b738e))
* **render:** integrate spatial lighting, streaming and per-view rendering ([c0c1183](https://github.com/Cyenoch/takten/commit/c0c1183c01e575e61ca2029ce6acb7fe41351a2c))

## [0.1.0-alpha.8](https://github.com/Cyenoch/takten/compare/@takten/core@0.1.0-alpha.7...@takten/core@0.1.0-alpha.8) (2026-12-29)


### Bug Fixes

* prepare committed model drivers before sampling step input ([1826107](https://github.com/Cyenoch/takten/commit/18261073783be7992d4bf0b27430c18d68c5dafd))
* record input edits separately from sampled replay data ([7b80c28](https://github.com/Cyenoch/takten/commit/7b80c2827f12623ae57448619d65f20f891e426b))

## [0.1.0-alpha.7](https://github.com/Cyenoch/takten/compare/@takten/core@0.1.0-alpha.6...@takten/core@0.1.0-alpha.7) (2026-12-28)


### Features

* **build,cli:** implement audit-target-specific-game-budgets ([4bb1e25](https://github.com/Cyenoch/takten/commit/4bb1e25738f6f7fa8aa10f184a051e8c8cbc4b3d))
* **debug,render:** implement measure-spatial-frame-costs ([0b856ad](https://github.com/Cyenoch/takten/commit/0b856ad4602769b7151843104be48447a7852156))
* **ecs,transform,physics3d,net:** implement reduce-spatial-rollback-working-set ([f7b4963](https://github.com/Cyenoch/takten/commit/f7b4963a4959412da25e06da6555576f40c28f2b))
* **input,camera,render,replay,net:** implement record-spatial-pointer-and-camera-samples ([d93578b](https://github.com/Cyenoch/takten/commit/d93578b235503e42455bfd4744b4f9cb52b11125))
* **net,math:** implement sample-authoritative-hit-history ([6da7c3b](https://github.com/Cyenoch/takten/commit/6da7c3b5bed3f6ca0ffbb649d58dc42a56bc6c1c))
* **physics3d:** implement add-nonallocating-spatial-queries ([967e7d6](https://github.com/Cyenoch/takten/commit/967e7d66f45bfa4092c60250b7a2e8d9bb479b31))
* **scene,build,editor:** implement compile-scene-presentation-bindings ([a48e8fe](https://github.com/Cyenoch/takten/commit/a48e8fe747734768e5e1f89e839406d6b9a1c21b))
* **server,net,core:** implement discipline-authoritative-room-ticks ([2200935](https://github.com/Cyenoch/takten/commit/22009350ca6578d002fb8f51dca715e346065b2d))
* ship spatial rendering, deterministic movement and large-world builds ([6b4b94d](https://github.com/Cyenoch/takten/commit/6b4b94ddbad0bc9c0ddb25953765f6aeac2220e4))
* **ui,render,build,frostline:** implement support-spatial-hud-and-retained-vector-primitives ([#11](https://github.com/Cyenoch/takten/issues/11)) ([6ddebd4](https://github.com/Cyenoch/takten/commit/6ddebd4dc55904de1683edc407c5d7901b8dd53a))

## [0.1.0-alpha.6](https://github.com/Cyenoch/takten/compare/@takten/core@0.1.0-alpha.5...@takten/core@0.1.0-alpha.6) (2026-12-24)


### Features

* add layered particle and spatial visual effects to the engine and editor ([bc9c165](https://github.com/Cyenoch/takten/commit/bc9c16532a35486df7f7047cb5dba1ed710f1fd4))
* integrate spatial gameplay, collision baking and 2D platform motion ([9d2a4aa](https://github.com/Cyenoch/takten/commit/9d2a4aa3c38ac3931d8c330427c13cbf5307918b))


### Bug Fixes

* **core:** reuse frame interval storage for visual effect timing ([65c1653](https://github.com/Cyenoch/takten/commit/65c16532f95fa7326d176643dfcb9279902b4257))

## [0.1.0-alpha.5](https://github.com/Cyenoch/takten/compare/@takten/core@0.1.0-alpha.4...@takten/core@0.1.0-alpha.5) (2026-12-23)


### Features

* **physics:** add deterministic 3D simulation and Rapier subpackages ([6496a15](https://github.com/Cyenoch/takten/commit/6496a15c43010a0b8b514ad4029d2105ffa28b64))

## [0.1.0-alpha.4](https://github.com/Cyenoch/takten/compare/@takten/core@0.1.0-alpha.3...@takten/core@0.1.0-alpha.4) (2026-12-22)


### ⚠ BREAKING CHANGES

* **render:** Narrow View by kind before using planar helpers. Custom RenderApi implementations must declare their spatial capability.

### Features

* **render:** add opt-in 3D rendering with Three.js and PixiJS ([e2816f2](https://github.com/Cyenoch/takten/commit/e2816f2e2220e25db262455369b33ed6c3945bd8))

## [0.1.0-alpha.3](https://github.com/Cyenoch/takten/compare/@takten/core@0.1.0-alpha.2...@takten/core@0.1.0-alpha.3) (2026-12-22)


### Features

* unify ECS authoring, project snapshots and replay across the editor and agent tools ([f87c8e6](https://github.com/Cyenoch/takten/commit/f87c8e6e36d6ffc6f585bf03584eb76b42b610f3))

## [0.1.0-alpha.2](https://github.com/Cyenoch/takten/compare/@takten/core@0.1.0-alpha.1...@takten/core@0.1.0-alpha.2) (2026-12-21)


### Bug Fixes

* **core-sim:** resolve all 12 core & simulation audit findings ([#18](https://github.com/Cyenoch/takten/issues/18)-1..[#18](https://github.com/Cyenoch/takten/issues/18)-12) ([e3b353a](https://github.com/Cyenoch/takten/commit/e3b353afb125561f9ecb034a2c892c40f84b2240))
