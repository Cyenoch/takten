# Changelog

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
