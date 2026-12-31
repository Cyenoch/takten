# Changelog

## [0.1.0-alpha.10](https://github.com/Cyenoch/takten/compare/@takten/scene@0.1.0-alpha.9...@takten/scene@0.1.0-alpha.10) (2026-12-31)


### Features

* **animation:** bake directional sprites and inspect their displayed motion ([635f628](https://github.com/Cyenoch/takten/commit/635f628f67f841fd5d9565e0a144b62bb17f9a08))
* **animation:** bake directional sprites and inspect their displayed motion ([1f203d5](https://github.com/Cyenoch/takten/commit/1f203d5d8dc93ff63bfffcc5ec6694c80cc205a9))
* reconcile local prediction, version scene saves and audit shipped game packages ([aec5969](https://github.com/Cyenoch/takten/commit/aec5969fd7956ac2419986f703b05b9f5777a43b))
* **render:** integrate spatial lighting, streaming and per-view rendering ([f81418a](https://github.com/Cyenoch/takten/commit/f81418acfeda2cd07a1265d0201ba01d6a5b738e))
* **render:** integrate spatial lighting, streaming and per-view rendering ([c0c1183](https://github.com/Cyenoch/takten/commit/c0c1183c01e575e61ca2029ce6acb7fe41351a2c))

## [0.1.0-alpha.9](https://github.com/Cyenoch/takten/compare/@takten/scene@0.1.0-alpha.8...@takten/scene@0.1.0-alpha.9) (2026-12-30)


### Features

* Track source identities for level objects and validate prefab links and variants. ([8e5ccce](https://github.com/Cyenoch/takten/commit/8e5ccce128fe987b77ddb9f5f25e1863b00064eb))

## [0.1.0-alpha.8](https://github.com/Cyenoch/takten/compare/@takten/scene@0.1.0-alpha.7...@takten/scene@0.1.0-alpha.8) (2026-12-29)


### Features

* ship spatial lighting, layered navigation, story and cinematic tools ([ed078b1](https://github.com/Cyenoch/takten/commit/ed078b1253bdcd37d7f768afe75d6b265c65fabd))

## [0.1.0-alpha.7](https://github.com/Cyenoch/takten/compare/@takten/scene@0.1.0-alpha.6...@takten/scene@0.1.0-alpha.7) (2026-12-28)


### Features

* **debug,render:** implement measure-spatial-frame-costs ([0b856ad](https://github.com/Cyenoch/takten/commit/0b856ad4602769b7151843104be48447a7852156))
* **render,graphics3d,assets,scene,audio:** implement core stream-spatial-environments-and-lods ([#16](https://github.com/Cyenoch/takten/issues/16)) ([82740f1](https://github.com/Cyenoch/takten/commit/82740f125ae47dbb14fd5881c5ec59058b54d058))
* **scene,build,editor:** implement compile-scene-presentation-bindings ([a48e8fe](https://github.com/Cyenoch/takten/commit/a48e8fe747734768e5e1f89e839406d6b9a1c21b))
* ship spatial rendering, deterministic movement and large-world builds ([6b4b94d](https://github.com/Cyenoch/takten/commit/6b4b94ddbad0bc9c0ddb25953765f6aeac2220e4))


### Bug Fixes

* validate both light components on mixed scene anchors ([2566eee](https://github.com/Cyenoch/takten/commit/2566eee571dfcd4be94452cea48ab6bde564862f))

## [0.1.0-alpha.6](https://github.com/Cyenoch/takten/compare/@takten/scene@0.1.0-alpha.5...@takten/scene@0.1.0-alpha.6) (2026-12-24)


### Features

* integrate spatial gameplay, collision baking and 2D platform motion ([9d2a4aa](https://github.com/Cyenoch/takten/commit/9d2a4aa3c38ac3931d8c330427c13cbf5307918b))

## [0.1.0-alpha.5](https://github.com/Cyenoch/takten/compare/@takten/scene@0.1.0-alpha.4...@takten/scene@0.1.0-alpha.5) (2026-12-23)


### Features

* **physics:** add deterministic 3D simulation and Rapier subpackages ([6496a15](https://github.com/Cyenoch/takten/commit/6496a15c43010a0b8b514ad4029d2105ffa28b64))

## [0.1.0-alpha.4](https://github.com/Cyenoch/takten/compare/@takten/scene@0.1.0-alpha.3...@takten/scene@0.1.0-alpha.4) (2026-12-22)


### ⚠ BREAKING CHANGES

* **render:** Narrow View by kind before using planar helpers. Custom RenderApi implementations must declare their spatial capability.

### Features

* **render:** add opt-in 3D rendering with Three.js and PixiJS ([e2816f2](https://github.com/Cyenoch/takten/commit/e2816f2e2220e25db262455369b33ed6c3945bd8))

## [0.1.0-alpha.3](https://github.com/Cyenoch/takten/compare/@takten/scene@0.1.0-alpha.2...@takten/scene@0.1.0-alpha.3) (2026-12-22)


### Features

* unify ECS authoring, project snapshots and replay across the editor and agent tools ([f87c8e6](https://github.com/Cyenoch/takten/commit/f87c8e6e36d6ffc6f585bf03584eb76b42b610f3))

## [0.1.0-alpha.2](https://github.com/Cyenoch/takten/compare/@takten/scene@0.1.0-alpha.1...@takten/scene@0.1.0-alpha.2) (2026-12-21)


### Bug Fixes

* **core-sim:** resolve all 12 core & simulation audit findings ([#18](https://github.com/Cyenoch/takten/issues/18)-1..[#18](https://github.com/Cyenoch/takten/issues/18)-12) ([e3b353a](https://github.com/Cyenoch/takten/commit/e3b353afb125561f9ecb034a2c892c40f84b2240))
