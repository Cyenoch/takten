# Changelog

## [0.1.0-alpha.12](https://github.com/Cyenoch/takten/compare/@takten/render-pixi@0.1.0-alpha.11...@takten/render-pixi@0.1.0-alpha.12) (2027-01-01)


### Bug Fixes

* **text:** keep visible HUD glyphs during font loading and warm-up ([f0b1cde](https://github.com/Cyenoch/takten/commit/f0b1cde5ae300946b7bf68783ae888abf047ed31))

## [0.1.0-alpha.11](https://github.com/Cyenoch/takten/compare/@takten/render-pixi@0.1.0-alpha.10...@takten/render-pixi@0.1.0-alpha.11) (2026-12-31)


### Features

* **animation:** bake directional sprites and inspect their displayed motion ([635f628](https://github.com/Cyenoch/takten/commit/635f628f67f841fd5d9565e0a144b62bb17f9a08))
* **animation:** bake directional sprites and inspect their displayed motion ([1f203d5](https://github.com/Cyenoch/takten/commit/1f203d5d8dc93ff63bfffcc5ec6694c80cc205a9))
* reconcile local prediction, version scene saves and audit shipped game packages ([aec5969](https://github.com/Cyenoch/takten/commit/aec5969fd7956ac2419986f703b05b9f5777a43b))
* **render:** integrate spatial lighting, streaming and per-view rendering ([f81418a](https://github.com/Cyenoch/takten/commit/f81418acfeda2cd07a1265d0201ba01d6a5b738e))
* **render:** integrate spatial lighting, streaming and per-view rendering ([c0c1183](https://github.com/Cyenoch/takten/commit/c0c1183c01e575e61ca2029ce6acb7fe41351a2c))


### Bug Fixes

* **render:** align rotated atlas outlines and sprite normal axes ([ba0a504](https://github.com/Cyenoch/takten/commit/ba0a50478234d4be731c804dc25308bbfae6dcc1))
* **render:** share sprite outline geometry across materials and portraits ([47f691f](https://github.com/Cyenoch/takten/commit/47f691f31559e33f6a19c39a06274e5fd590baa5))


### Performance Improvements

* **render:** reuse unchanged normal and instance buffers ([4b08d14](https://github.com/Cyenoch/takten/commit/4b08d145a15bcdb8cb24fafa7453fde2a5b12c4d))
* **render:** share the WebGPU display attachment with Pixi ([47bcd79](https://github.com/Cyenoch/takten/commit/47bcd7933e94681fbb42787a0e25b69506b66c8f))

## [0.1.0-alpha.10](https://github.com/Cyenoch/takten/compare/@takten/render-pixi@0.1.0-alpha.9...@takten/render-pixi@0.1.0-alpha.10) (2026-12-30)


### Features

* preserve 2D artwork and bindings across import and recovery ([7d7d188](https://github.com/Cyenoch/takten/commit/7d7d1883894e0eb2e97833bf8945e0177cce8259))

## [0.1.0-alpha.9](https://github.com/Cyenoch/takten/compare/@takten/render-pixi@0.1.0-alpha.8...@takten/render-pixi@0.1.0-alpha.9) (2026-12-30)


### Features

* Batch compatible sprite materials across textures in draw order. Use shader coverage for normals and report what breaks a batch. ([8e5ccce](https://github.com/Cyenoch/takten/commit/8e5ccce128fe987b77ddb9f5f25e1863b00064eb))

## [0.1.0-alpha.8](https://github.com/Cyenoch/takten/compare/@takten/render-pixi@0.1.0-alpha.7...@takten/render-pixi@0.1.0-alpha.8) (2026-12-29)


### Features

* ship spatial lighting, layered navigation, story and cinematic tools ([ed078b1](https://github.com/Cyenoch/takten/commit/ed078b1253bdcd37d7f768afe75d6b265c65fabd))


### Bug Fixes

* align sequence previews, nested loop events and spatial boundaries ([7be408a](https://github.com/Cyenoch/takten/commit/7be408a90320122f3103fc344f22bc3b286212c9))
* align shadow coverage, preview revisions and movie playback ([2249ed6](https://github.com/Cyenoch/takten/commit/2249ed69ffc5edf610c58ed00b02f372dcbd72ae))
* stabilize spatial queries, waypoint arrival and camera rendering ([ec3e92d](https://github.com/Cyenoch/takten/commit/ec3e92d48d511dfb9e568e6d8d6a6e800549c4fb))

## [0.1.0-alpha.7](https://github.com/Cyenoch/takten/compare/@takten/render-pixi@0.1.0-alpha.6...@takten/render-pixi@0.1.0-alpha.7) (2026-12-28)


### Features

* **animation,graphics3d,render-pixi,editor:** implement layer-spatial-animation-machines ([997b9c6](https://github.com/Cyenoch/takten/commit/997b9c66cb95b97f58eb0c8eaedcfda208b7210f))
* **debug,render:** implement measure-spatial-frame-costs ([0b856ad](https://github.com/Cyenoch/takten/commit/0b856ad4602769b7151843104be48447a7852156))
* **graphics3d,render,render-pixi,build,frostline:** implement add-lit-surfaces-and-cutaways ([#06](https://github.com/Cyenoch/takten/issues/06)) ([9d8fc0f](https://github.com/Cyenoch/takten/commit/9d8fc0f6e5d323e8f2dfe57a7e1ec80ec7523782))
* **platform,render,render-pixi:** guard web Ctrl game shortcuts, fullscreen keyboard lock, preventUnload, and optional SurfaceProgram wgsl ([3083de0](https://github.com/Cyenoch/takten/commit/3083de07f9765619dfae10943a4cd3039827195f))
* **render-pixi:** preserve linear HDR output from 3D views into post-processing ([53da5a3](https://github.com/Cyenoch/takten/commit/53da5a3b2360be87ca1d46d54bb4056ab13fc0bd))
* **render-pixi:** texel-snap directional shadows with soft PCF radius ([771f110](https://github.com/Cyenoch/takten/commit/771f110d951b1fc9cef9a96b17b56666d90f90bf))
* **render,graphics3d,assets,scene,audio:** implement core stream-spatial-environments-and-lods ([#16](https://github.com/Cyenoch/takten/issues/16)) ([82740f1](https://github.com/Cyenoch/takten/commit/82740f125ae47dbb14fd5881c5ec59058b54d058))
* **render,graphics3d,render-pixi:** implement retain-spatial-view-resources ([1c3c520](https://github.com/Cyenoch/takten/commit/1c3c520340aeb469046efb422318e400eada7fbb))
* ship spatial rendering, deterministic movement and large-world builds ([6b4b94d](https://github.com/Cyenoch/takten/commit/6b4b94ddbad0bc9c0ddb25953765f6aeac2220e4))
* **ui,render,build,frostline:** implement support-spatial-hud-and-retained-vector-primitives ([#11](https://github.com/Cyenoch/takten/issues/11)) ([6ddebd4](https://github.com/Cyenoch/takten/commit/6ddebd4dc55904de1683edc407c5d7901b8dd53a))


### Bug Fixes

* preserve view, motion and session state across retries ([5f32339](https://github.com/Cyenoch/takten/commit/5f3233991d4d7a0252e410f2a1f0e3eabb472f03))
* validate shadow volumes before rendering and qualify native builds ([5aa3eb8](https://github.com/Cyenoch/takten/commit/5aa3eb8e330d7fb7c6b936287f8294b232db2376))

## [0.1.0-alpha.6](https://github.com/Cyenoch/takten/compare/@takten/render-pixi@0.1.0-alpha.5...@takten/render-pixi@0.1.0-alpha.6) (2026-12-24)


### Features

* add layered particle and spatial visual effects to the engine and editor ([bc9c165](https://github.com/Cyenoch/takten/commit/bc9c16532a35486df7f7047cb5dba1ed710f1fd4))
* integrate spatial gameplay, collision baking and 2D platform motion ([9d2a4aa](https://github.com/Cyenoch/takten/commit/9d2a4aa3c38ac3931d8c330427c13cbf5307918b))
* ship Frostline, Emberfall, the Takten website and voxel editing tools ([f534b1d](https://github.com/Cyenoch/takten/commit/f534b1de3834f69fda491df38de0ebf47bc3ab0c))
* **vfx:** ship programmable particle systems and Glass Guardian ([791427e](https://github.com/Cyenoch/takten/commit/791427e14de9e8a408cb051f081b73770ef45b5d))

## [0.1.0-alpha.5](https://github.com/Cyenoch/takten/compare/@takten/render-pixi@0.1.0-alpha.4...@takten/render-pixi@0.1.0-alpha.5) (2026-12-23)


### Features

* add voxel modeling and 3D animation authoring ([e0bce65](https://github.com/Cyenoch/takten/commit/e0bce65ac58c6886d8fd72a960f43fd36f6fb42b))
* **physics:** add deterministic 3D simulation and Rapier subpackages ([6496a15](https://github.com/Cyenoch/takten/commit/6496a15c43010a0b8b514ad4029d2105ffa28b64))

## [0.1.0-alpha.4](https://github.com/Cyenoch/takten/compare/@takten/render-pixi@0.1.0-alpha.3...@takten/render-pixi@0.1.0-alpha.4) (2026-12-22)


### ⚠ BREAKING CHANGES

* **render:** Narrow View by kind before using planar helpers. Custom RenderApi implementations must declare their spatial capability.

### Features

* **render:** add opt-in 3D rendering with Three.js and PixiJS ([e2816f2](https://github.com/Cyenoch/takten/commit/e2816f2e2220e25db262455369b33ed6c3945bd8))


### Bug Fixes

* preserve 3D scene startup and package metadata across release builds ([16516d7](https://github.com/Cyenoch/takten/commit/16516d774019cd671d9a39573b192a478611e8d3))

## [0.1.0-alpha.3](https://github.com/Cyenoch/takten/compare/@takten/render-pixi@0.1.0-alpha.2...@takten/render-pixi@0.1.0-alpha.3) (2026-12-21)


### Bug Fixes

* **render,audio,native-host:** remediate rendering, audio, and FFI audit findings ([016de38](https://github.com/Cyenoch/takten/commit/016de38c8c95740ebe5149f1b0b043040d17dff8))

## [0.1.0-alpha.2](https://github.com/Cyenoch/takten/compare/@takten/render-pixi@0.1.0-alpha.1...@takten/render-pixi@0.1.0-alpha.2) (2026-12-21)


### Bug Fixes

* **deps:** upgrade Bun to 1.5.0 and migrate toolchain ([684e4e6](https://github.com/Cyenoch/takten/commit/684e4e6cf4c8227888e13a83f86ecd2df9888973))
