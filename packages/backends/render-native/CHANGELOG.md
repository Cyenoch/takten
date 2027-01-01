# Changelog

## [0.1.0-alpha.11](https://github.com/Cyenoch/takten/compare/@takten/render-native@0.1.0-alpha.10...@takten/render-native@0.1.0-alpha.11) (2027-01-01)


### Bug Fixes

* **render-native:** tint UI content without painting transparent pixels ([1f5dca3](https://github.com/Cyenoch/takten/commit/1f5dca30e218ab49ffa9e2daeaaad3a2d3b3baf1))
* **render-native:** tint UI content without painting transparent pixels ([5968509](https://github.com/Cyenoch/takten/commit/59685091f710395576238c3270e866f46816e386))

## [0.1.0-alpha.10](https://github.com/Cyenoch/takten/compare/@takten/render-native@0.1.0-alpha.9...@takten/render-native@0.1.0-alpha.10) (2026-12-31)


### Features

* **render:** integrate spatial lighting, streaming and per-view rendering ([f81418a](https://github.com/Cyenoch/takten/commit/f81418acfeda2cd07a1265d0201ba01d6a5b738e))
* **render:** integrate spatial lighting, streaming and per-view rendering ([c0c1183](https://github.com/Cyenoch/takten/commit/c0c1183c01e575e61ca2029ce6acb7fe41351a2c))

## [0.1.0-alpha.9](https://github.com/Cyenoch/takten/compare/@takten/render-native@0.1.0-alpha.8...@takten/render-native@0.1.0-alpha.9) (2026-12-30)


### Features

* preserve 2D artwork and bindings across import and recovery ([7d7d188](https://github.com/Cyenoch/takten/commit/7d7d1883894e0eb2e97833bf8945e0177cce8259))

## [0.1.0-alpha.8](https://github.com/Cyenoch/takten/compare/@takten/render-native@0.1.0-alpha.7...@takten/render-native@0.1.0-alpha.8) (2026-12-29)


### Features

* ship spatial lighting, layered navigation, story and cinematic tools ([ed078b1](https://github.com/Cyenoch/takten/commit/ed078b1253bdcd37d7f768afe75d6b265c65fabd))


### Bug Fixes

* align shadow coverage, preview revisions and movie playback ([2249ed6](https://github.com/Cyenoch/takten/commit/2249ed69ffc5edf610c58ed00b02f372dcbd72ae))

## [0.1.0-alpha.7](https://github.com/Cyenoch/takten/compare/@takten/render-native@0.1.0-alpha.6...@takten/render-native@0.1.0-alpha.7) (2026-12-28)


### Features

* **debug,render:** implement measure-spatial-frame-costs ([0b856ad](https://github.com/Cyenoch/takten/commit/0b856ad4602769b7151843104be48447a7852156))
* **render,graphics3d,assets,scene,audio:** implement core stream-spatial-environments-and-lods ([#16](https://github.com/Cyenoch/takten/issues/16)) ([82740f1](https://github.com/Cyenoch/takten/commit/82740f125ae47dbb14fd5881c5ec59058b54d058))
* ship spatial rendering, deterministic movement and large-world builds ([6b4b94d](https://github.com/Cyenoch/takten/commit/6b4b94ddbad0bc9c0ddb25953765f6aeac2220e4))


### Bug Fixes

* preserve view, motion and session state across retries ([5f32339](https://github.com/Cyenoch/takten/commit/5f3233991d4d7a0252e410f2a1f0e3eabb472f03))

## [0.1.0-alpha.6](https://github.com/Cyenoch/takten/compare/@takten/render-native@0.1.0-alpha.5...@takten/render-native@0.1.0-alpha.6) (2026-12-24)


### Features

* integrate spatial gameplay, collision baking and 2D platform motion ([9d2a4aa](https://github.com/Cyenoch/takten/commit/9d2a4aa3c38ac3931d8c330427c13cbf5307918b))
* **vfx:** ship programmable particle systems and Glass Guardian ([791427e](https://github.com/Cyenoch/takten/commit/791427e14de9e8a408cb051f081b73770ef45b5d))

## [0.1.0-alpha.5](https://github.com/Cyenoch/takten/compare/@takten/render-native@0.1.0-alpha.4...@takten/render-native@0.1.0-alpha.5) (2026-12-22)


### ⚠ BREAKING CHANGES

* **render:** Narrow View by kind before using planar helpers. Custom RenderApi implementations must declare their spatial capability.

### Features

* **render:** add opt-in 3D rendering with Three.js and PixiJS ([e2816f2](https://github.com/Cyenoch/takten/commit/e2816f2e2220e25db262455369b33ed6c3945bd8))

## [0.1.0-alpha.4](https://github.com/Cyenoch/takten/compare/@takten/render-native@0.1.0-alpha.3...@takten/render-native@0.1.0-alpha.4) (2026-12-21)


### Bug Fixes

* **render,audio,native-host:** remediate rendering, audio, and FFI audit findings ([016de38](https://github.com/Cyenoch/takten/commit/016de38c8c95740ebe5149f1b0b043040d17dff8))

## [0.1.0-alpha.3](https://github.com/Cyenoch/takten/compare/@takten/render-native@0.1.0-alpha.2...@takten/render-native@0.1.0-alpha.3) (2026-12-21)


### Bug Fixes

* **ci:** exclude .native modules from portable tsconfig.game.json, drop Buffer in render-native, and install libxtst-dev for Linux SDL3 ([dc0ce3c](https://github.com/Cyenoch/takten/commit/dc0ce3c208159befbd3168c6a77594a10f2d7345))

## [0.1.0-alpha.2](https://github.com/Cyenoch/takten/compare/@takten/render-native@0.1.0-alpha.1...@takten/render-native@0.1.0-alpha.2) (2026-12-21)


### Features

* **native:** add pure-Rust sdl3+wgpu native host, render/audio backends, and native desktop target ([898d188](https://github.com/Cyenoch/takten/commit/898d1880a85b15a569f13cbb00c788222f993177))
* **render-native:** add offscreen RenderTarget for fullscreen PostShader and PrefabPortrait baking ([d6c291e](https://github.com/Cyenoch/takten/commit/d6c291edff81e6ab283018f8a6b6c9c9e2a84b39))


### Bug Fixes

* **native:** resolve swapchain resize, macOS codesign, audio fade, playtest SHA-256, and render-native review findings ([6ba3471](https://github.com/Cyenoch/takten/commit/6ba3471e815755195e9e3ace367e61e2c3235fe6))
