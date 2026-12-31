# Changelog

## [0.1.0-alpha.6](https://github.com/Cyenoch/takten/compare/@takten/math@0.1.0-alpha.5...@takten/math@0.1.0-alpha.6) (2026-12-31)


### Features

* **render:** integrate spatial lighting, streaming and per-view rendering ([f81418a](https://github.com/Cyenoch/takten/commit/f81418acfeda2cd07a1265d0201ba01d6a5b738e))
* **render:** integrate spatial lighting, streaming and per-view rendering ([c0c1183](https://github.com/Cyenoch/takten/commit/c0c1183c01e575e61ca2029ce6acb7fe41351a2c))

## [0.1.0-alpha.5](https://github.com/Cyenoch/takten/compare/@takten/math@0.1.0-alpha.4...@takten/math@0.1.0-alpha.5) (2026-12-29)


### Features

* ship spatial lighting, layered navigation, story and cinematic tools ([ed078b1](https://github.com/Cyenoch/takten/commit/ed078b1253bdcd37d7f768afe75d6b265c65fabd))


### Bug Fixes

* align sequence previews, nested loop events and spatial boundaries ([7be408a](https://github.com/Cyenoch/takten/commit/7be408a90320122f3103fc344f22bc3b286212c9))
* intersect rotated terrain crests in world space ([8c3733b](https://github.com/Cyenoch/takten/commit/8c3733bfeafca3a63c9c09e08325e367b1ad5a1b))
* keep restored poses, navigation and recovered saves consistent ([a750e59](https://github.com/Cyenoch/takten/commit/a750e599f0099251a81715511fa5b755766e4033))
* preserve exact midpoint contacts on translated terrain crests ([fe696b0](https://github.com/Cyenoch/takten/commit/fe696b0e79ac4df5c04ab9f508b1c2a4d7506b89))
* preserve off-center contacts on rotated terrain edges ([5d2829a](https://github.com/Cyenoch/takten/commit/5d2829a894e13322bd2f9e2dffa33a255fb547fd))
* preserve short saves across codec changes and center terrain edge interpolation ([6e450a0](https://github.com/Cyenoch/takten/commit/6e450a0f2ccb31aa5071ad930125ff6cfb39c5da))
* recover staged saves and resolve terrain contacts at exact boundaries ([8b38940](https://github.com/Cyenoch/takten/commit/8b38940730c5bfc6a5ff9d3c4b762eddc5caf8a8))
* resolve finite terrain edges and keep playback on the same loop clock ([69cbb89](https://github.com/Cyenoch/takten/commit/69cbb89ce3f303a44723e0fa20f3e67e1f99e8b4))
* sample repeated frame intervals and terrain edges consistently ([7ba4c07](https://github.com/Cyenoch/takten/commit/7ba4c0721567902db63b4e5c575e2fcaf0639b31))
* solve terrain edge contacts before clipping ray distances ([4d2778a](https://github.com/Cyenoch/takten/commit/4d2778a5583f025a158566d2f2f3fc516276eebc))
* stabilize spatial queries, waypoint arrival and camera rendering ([ec3e92d](https://github.com/Cyenoch/takten/commit/ec3e92d48d511dfb9e568e6d8d6a6e800549c4fb))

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
