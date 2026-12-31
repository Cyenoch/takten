# Changelog

## [0.1.0-alpha.11](https://github.com/Cyenoch/takten/compare/@takten/media@0.1.0-alpha.10...@takten/media@0.1.0-alpha.11) (2026-12-31)


### Features

* **animation:** bake directional sprites and inspect their displayed motion ([635f628](https://github.com/Cyenoch/takten/commit/635f628f67f841fd5d9565e0a144b62bb17f9a08))
* **animation:** bake directional sprites and inspect their displayed motion ([1f203d5](https://github.com/Cyenoch/takten/commit/1f203d5d8dc93ff63bfffcc5ec6694c80cc205a9))
* reconcile local prediction, version scene saves and audit shipped game packages ([aec5969](https://github.com/Cyenoch/takten/commit/aec5969fd7956ac2419986f703b05b9f5777a43b))
* **render:** integrate spatial lighting, streaming and per-view rendering ([f81418a](https://github.com/Cyenoch/takten/commit/f81418acfeda2cd07a1265d0201ba01d6a5b738e))
* **render:** integrate spatial lighting, streaming and per-view rendering ([c0c1183](https://github.com/Cyenoch/takten/commit/c0c1183c01e575e61ca2029ce6acb7fe41351a2c))

## [0.1.0-alpha.10](https://github.com/Cyenoch/takten/compare/@takten/media@0.1.0-alpha.9...@takten/media@0.1.0-alpha.10) (2026-12-30)


### Features

* preserve 2D artwork and bindings across import and recovery ([7d7d188](https://github.com/Cyenoch/takten/commit/7d7d1883894e0eb2e97833bf8945e0177cce8259))

## [0.1.0-alpha.9](https://github.com/Cyenoch/takten/compare/@takten/media@0.1.0-alpha.8...@takten/media@0.1.0-alpha.9) (2026-12-30)


### Features

* Preserve local edits during map and Aseprite reimports and recover interrupted asset writes. ([8e5ccce](https://github.com/Cyenoch/takten/commit/8e5ccce128fe987b77ddb9f5f25e1863b00064eb))

## [0.1.0-alpha.8](https://github.com/Cyenoch/takten/compare/@takten/media@0.1.0-alpha.7...@takten/media@0.1.0-alpha.8) (2026-12-29)


### Features

* ship spatial lighting, layered navigation, story and cinematic tools ([ed078b1](https://github.com/Cyenoch/takten/commit/ed078b1253bdcd37d7f768afe75d6b265c65fabd))

## [0.1.0-alpha.7](https://github.com/Cyenoch/takten/compare/@takten/media@0.1.0-alpha.6...@takten/media@0.1.0-alpha.7) (2026-12-28)


### Features

* **animation,graphics3d,render-pixi,editor:** implement layer-spatial-animation-machines ([997b9c6](https://github.com/Cyenoch/takten/commit/997b9c66cb95b97f58eb0c8eaedcfda208b7210f))
* **graphics3d,render,render-pixi,build,frostline:** implement add-lit-surfaces-and-cutaways ([#06](https://github.com/Cyenoch/takten/issues/06)) ([9d8fc0f](https://github.com/Cyenoch/takten/commit/9d8fc0f6e5d323e8f2dfe57a7e1ec80ec7523782))
* **render,graphics3d,assets,scene,audio:** implement core stream-spatial-environments-and-lods ([#16](https://github.com/Cyenoch/takten/issues/16)) ([82740f1](https://github.com/Cyenoch/takten/commit/82740f125ae47dbb14fd5881c5ec59058b54d058))
* ship spatial rendering, deterministic movement and large-world builds ([6b4b94d](https://github.com/Cyenoch/takten/commit/6b4b94ddbad0bc9c0ddb25953765f6aeac2220e4))

## [0.1.0-alpha.6](https://github.com/Cyenoch/takten/compare/@takten/media@0.1.0-alpha.5...@takten/media@0.1.0-alpha.6) (2026-12-24)


### Features

* integrate spatial gameplay, collision baking and 2D platform motion ([9d2a4aa](https://github.com/Cyenoch/takten/commit/9d2a4aa3c38ac3931d8c330427c13cbf5307918b))
* ship Frostline, Emberfall, the Takten website and voxel editing tools ([f534b1d](https://github.com/Cyenoch/takten/commit/f534b1de3834f69fda491df38de0ebf47bc3ab0c))
* **vfx:** ship programmable particle systems and Glass Guardian ([791427e](https://github.com/Cyenoch/takten/commit/791427e14de9e8a408cb051f081b73770ef45b5d))

## [0.1.0-alpha.5](https://github.com/Cyenoch/takten/compare/@takten/media@0.1.0-alpha.4...@takten/media@0.1.0-alpha.5) (2026-12-23)


### Features

* add voxel modeling and 3D animation authoring ([e0bce65](https://github.com/Cyenoch/takten/commit/e0bce65ac58c6886d8fd72a960f43fd36f6fb42b))

## [0.1.0-alpha.4](https://github.com/Cyenoch/takten/compare/@takten/media@0.1.0-alpha.3...@takten/media@0.1.0-alpha.4) (2026-12-22)


### ⚠ BREAKING CHANGES

* **render:** Narrow View by kind before using planar helpers. Custom RenderApi implementations must declare their spatial capability.

### Features

* **render:** add opt-in 3D rendering with Three.js and PixiJS ([e2816f2](https://github.com/Cyenoch/takten/commit/e2816f2e2220e25db262455369b33ed6c3945bd8))

## [0.1.0-alpha.3](https://github.com/Cyenoch/takten/compare/@takten/media@0.1.0-alpha.2...@takten/media@0.1.0-alpha.3) (2026-12-22)


### Features

* unify ECS authoring, project snapshots and replay across the editor and agent tools ([f87c8e6](https://github.com/Cyenoch/takten/commit/f87c8e6e36d6ffc6f585bf03584eb76b42b610f3))

## [0.1.0-alpha.2](https://github.com/Cyenoch/takten/compare/@takten/media@0.1.0-alpha.1...@takten/media@0.1.0-alpha.2) (2026-12-21)


### Features

* **cloudflare:** add Cloudflare Workers target, precompiled WASM, and portable server runtime ([ca7376c](https://github.com/Cyenoch/takten/commit/ca7376c8bc82e64c130f83da6aebc9e5ee4b23da))
