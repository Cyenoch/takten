# Changelog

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
