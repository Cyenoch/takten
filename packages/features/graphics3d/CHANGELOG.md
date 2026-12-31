# Changelog

## [0.1.0-alpha.7](https://github.com/Cyenoch/takten/compare/@takten/graphics3d@0.1.0-alpha.6...@takten/graphics3d@0.1.0-alpha.7) (2026-12-31)


### Features

* **animation:** bake directional sprites and inspect their displayed motion ([635f628](https://github.com/Cyenoch/takten/commit/635f628f67f841fd5d9565e0a144b62bb17f9a08))
* **animation:** bake directional sprites and inspect their displayed motion ([1f203d5](https://github.com/Cyenoch/takten/commit/1f203d5d8dc93ff63bfffcc5ec6694c80cc205a9))
* **render:** integrate spatial lighting, streaming and per-view rendering ([f81418a](https://github.com/Cyenoch/takten/commit/f81418acfeda2cd07a1265d0201ba01d6a5b738e))
* **render:** integrate spatial lighting, streaming and per-view rendering ([c0c1183](https://github.com/Cyenoch/takten/commit/c0c1183c01e575e61ca2029ce6acb7fe41351a2c))

## [0.1.0-alpha.6](https://github.com/Cyenoch/takten/compare/@takten/graphics3d@0.1.0-alpha.5...@takten/graphics3d@0.1.0-alpha.6) (2026-12-29)


### Features

* ship spatial lighting, layered navigation, story and cinematic tools ([ed078b1](https://github.com/Cyenoch/takten/commit/ed078b1253bdcd37d7f768afe75d6b265c65fabd))


### Bug Fixes

* keep restored poses, navigation and recovered saves consistent ([a750e59](https://github.com/Cyenoch/takten/commit/a750e599f0099251a81715511fa5b755766e4033))
* stabilize spatial queries, waypoint arrival and camera rendering ([ec3e92d](https://github.com/Cyenoch/takten/commit/ec3e92d48d511dfb9e568e6d8d6a6e800549c4fb))

## [0.1.0-alpha.5](https://github.com/Cyenoch/takten/compare/@takten/graphics3d@0.1.0-alpha.4...@takten/graphics3d@0.1.0-alpha.5) (2026-12-28)


### Features

* **animation,graphics3d,render-pixi,editor:** implement layer-spatial-animation-machines ([997b9c6](https://github.com/Cyenoch/takten/commit/997b9c66cb95b97f58eb0c8eaedcfda208b7210f))
* **graphics3d,render,render-pixi,build,frostline:** implement add-lit-surfaces-and-cutaways ([#06](https://github.com/Cyenoch/takten/issues/06)) ([9d8fc0f](https://github.com/Cyenoch/takten/commit/9d8fc0f6e5d323e8f2dfe57a7e1ec80ec7523782))
* **render,graphics3d,assets,scene,audio:** implement core stream-spatial-environments-and-lods ([#16](https://github.com/Cyenoch/takten/issues/16)) ([82740f1](https://github.com/Cyenoch/takten/commit/82740f125ae47dbb14fd5881c5ec59058b54d058))
* **render,graphics3d,render-pixi:** implement retain-spatial-view-resources ([1c3c520](https://github.com/Cyenoch/takten/commit/1c3c520340aeb469046efb422318e400eada7fbb))
* ship spatial rendering, deterministic movement and large-world builds ([6b4b94d](https://github.com/Cyenoch/takten/commit/6b4b94ddbad0bc9c0ddb25953765f6aeac2220e4))
* **ui,render,build,frostline:** implement support-spatial-hud-and-retained-vector-primitives ([#11](https://github.com/Cyenoch/takten/issues/11)) ([6ddebd4](https://github.com/Cyenoch/takten/commit/6ddebd4dc55904de1683edc407c5d7901b8dd53a))


### Bug Fixes

* **graphics3d,release,cli,editor:** localize new 3D authoring labels and align release/room-container/editor tests ([9df604b](https://github.com/Cyenoch/takten/commit/9df604bcfab8b5d9e069bb78561d1e7d96c6ead6))
* preserve view, motion and session state across retries ([5f32339](https://github.com/Cyenoch/takten/commit/5f3233991d4d7a0252e410f2a1f0e3eabb472f03))
* validate both light components on mixed scene anchors ([2566eee](https://github.com/Cyenoch/takten/commit/2566eee571dfcd4be94452cea48ab6bde564862f))
* validate shadow volumes before rendering and qualify native builds ([5aa3eb8](https://github.com/Cyenoch/takten/commit/5aa3eb8e330d7fb7c6b936287f8294b232db2376))

## [0.1.0-alpha.4](https://github.com/Cyenoch/takten/compare/@takten/graphics3d@0.1.0-alpha.3...@takten/graphics3d@0.1.0-alpha.4) (2026-12-24)


### Features

* add layered particle and spatial visual effects to the engine and editor ([bc9c165](https://github.com/Cyenoch/takten/commit/bc9c16532a35486df7f7047cb5dba1ed710f1fd4))
* **vfx:** ship programmable particle systems and Glass Guardian ([791427e](https://github.com/Cyenoch/takten/commit/791427e14de9e8a408cb051f081b73770ef45b5d))

## [0.1.0-alpha.3](https://github.com/Cyenoch/takten/compare/@takten/graphics3d@0.1.0-alpha.2...@takten/graphics3d@0.1.0-alpha.3) (2026-12-23)


### Features

* add voxel modeling and 3D animation authoring ([e0bce65](https://github.com/Cyenoch/takten/commit/e0bce65ac58c6886d8fd72a960f43fd36f6fb42b))
* **physics:** add deterministic 3D simulation and Rapier subpackages ([6496a15](https://github.com/Cyenoch/takten/commit/6496a15c43010a0b8b514ad4029d2105ffa28b64))

## [0.1.0-alpha.2](https://github.com/Cyenoch/takten/compare/@takten/graphics3d@0.1.0-alpha.1...@takten/graphics3d@0.1.0-alpha.2) (2026-12-22)


### ⚠ BREAKING CHANGES

* **render:** Narrow View by kind before using planar helpers. Custom RenderApi implementations must declare their spatial capability.

### Features

* **render:** add opt-in 3D rendering with Three.js and PixiJS ([e2816f2](https://github.com/Cyenoch/takten/commit/e2816f2e2220e25db262455369b33ed6c3945bd8))


### Bug Fixes

* preserve 3D scene startup and package metadata across release builds ([16516d7](https://github.com/Cyenoch/takten/commit/16516d774019cd671d9a39573b192a478611e8d3))
