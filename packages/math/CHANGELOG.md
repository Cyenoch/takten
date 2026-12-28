# Changelog

## [0.1.0-alpha.4](https://github.com/Cyenoch/takten/compare/@takten/math@0.1.0-alpha.3...@takten/math@0.1.0-alpha.4) (2026-12-28)


### Features

* **net,math:** implement sample-authoritative-hit-history ([6da7c3b](https://github.com/Cyenoch/takten/commit/6da7c3b5bed3f6ca0ffbb649d58dc42a56bc6c1c))
* **render,graphics3d,assets,scene,audio:** implement core stream-spatial-environments-and-lods ([#16](https://github.com/Cyenoch/takten/issues/16)) ([82740f1](https://github.com/Cyenoch/takten/commit/82740f125ae47dbb14fd5881c5ec59058b54d058))
* ship spatial rendering, deterministic movement and large-world builds ([6b4b94d](https://github.com/Cyenoch/takten/commit/6b4b94ddbad0bc9c0ddb25953765f6aeac2220e4))


### Performance Improvements

* **physics3d:** reuse static motor scratch across corrections ([7c8c6d7](https://github.com/Cyenoch/takten/commit/7c8c6d7c319b689a4ff0fbdbfdf42c7db1d0e8b5))

## [0.1.0-alpha.3](https://github.com/Cyenoch/takten/compare/@takten/math@0.1.0-alpha.2...@takten/math@0.1.0-alpha.3) (2026-12-24)


### Features

* integrate spatial gameplay, collision baking and 2D platform motion ([9d2a4aa](https://github.com/Cyenoch/takten/commit/9d2a4aa3c38ac3931d8c330427c13cbf5307918b))

## [0.1.0-alpha.2](https://github.com/Cyenoch/takten/compare/@takten/math@0.1.0-alpha.1...@takten/math@0.1.0-alpha.2) (2026-12-22)


### ⚠ BREAKING CHANGES

* **render:** Narrow View by kind before using planar helpers. Custom RenderApi implementations must declare their spatial capability.

### Features

* **render:** add opt-in 3D rendering with Three.js and PixiJS ([e2816f2](https://github.com/Cyenoch/takten/commit/e2816f2e2220e25db262455369b33ed6c3945bd8))
