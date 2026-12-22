# Changelog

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
