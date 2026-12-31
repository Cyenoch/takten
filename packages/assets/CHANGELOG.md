# Changelog

## [0.1.0-alpha.8](https://github.com/Cyenoch/takten/compare/@takten/assets@0.1.0-alpha.7...@takten/assets@0.1.0-alpha.8) (2026-12-31)


### Features

* **render:** integrate spatial lighting, streaming and per-view rendering ([f81418a](https://github.com/Cyenoch/takten/commit/f81418acfeda2cd07a1265d0201ba01d6a5b738e))
* **render:** integrate spatial lighting, streaming and per-view rendering ([c0c1183](https://github.com/Cyenoch/takten/commit/c0c1183c01e575e61ca2029ce6acb7fe41351a2c))

## [0.1.0-alpha.7](https://github.com/Cyenoch/takten/compare/@takten/assets@0.1.0-alpha.6...@takten/assets@0.1.0-alpha.7) (2026-12-29)


### Features

* ship spatial lighting, layered navigation, story and cinematic tools ([ed078b1](https://github.com/Cyenoch/takten/commit/ed078b1253bdcd37d7f768afe75d6b265c65fabd))

## [0.1.0-alpha.6](https://github.com/Cyenoch/takten/compare/@takten/assets@0.1.0-alpha.5...@takten/assets@0.1.0-alpha.6) (2026-12-28)


### Features

* **render,graphics3d,assets,scene,audio:** implement core stream-spatial-environments-and-lods ([#16](https://github.com/Cyenoch/takten/issues/16)) ([82740f1](https://github.com/Cyenoch/takten/commit/82740f125ae47dbb14fd5881c5ec59058b54d058))
* ship spatial rendering, deterministic movement and large-world builds ([6b4b94d](https://github.com/Cyenoch/takten/commit/6b4b94ddbad0bc9c0ddb25953765f6aeac2220e4))


### Bug Fixes

* preserve view, motion and session state across retries ([5f32339](https://github.com/Cyenoch/takten/commit/5f3233991d4d7a0252e410f2a1f0e3eabb472f03))

## [0.1.0-alpha.5](https://github.com/Cyenoch/takten/compare/@takten/assets@0.1.0-alpha.4...@takten/assets@0.1.0-alpha.5) (2026-12-24)


### Features

* add layered particle and spatial visual effects to the engine and editor ([bc9c165](https://github.com/Cyenoch/takten/commit/bc9c16532a35486df7f7047cb5dba1ed710f1fd4))

## [0.1.0-alpha.4](https://github.com/Cyenoch/takten/compare/@takten/assets@0.1.0-alpha.3...@takten/assets@0.1.0-alpha.4) (2026-12-23)


### Features

* add voxel modeling and 3D animation authoring ([e0bce65](https://github.com/Cyenoch/takten/commit/e0bce65ac58c6886d8fd72a960f43fd36f6fb42b))

## [0.1.0-alpha.3](https://github.com/Cyenoch/takten/compare/@takten/assets@0.1.0-alpha.2...@takten/assets@0.1.0-alpha.3) (2026-12-22)


### ⚠ BREAKING CHANGES

* **render:** Narrow View by kind before using planar helpers. Custom RenderApi implementations must declare their spatial capability.

### Features

* **render:** add opt-in 3D rendering with Three.js and PixiJS ([e2816f2](https://github.com/Cyenoch/takten/commit/e2816f2e2220e25db262455369b33ed6c3945bd8))

## [0.1.0-alpha.2](https://github.com/Cyenoch/takten/compare/@takten/assets@0.1.0-alpha.1...@takten/assets@0.1.0-alpha.2) (2026-12-21)


### Performance Improvements

* **aot:** optimize ECS, feature systems, and Box2D hot paths for Bun AOT ([943788e](https://github.com/Cyenoch/takten/commit/943788e297773547fad275c944e217fd010f01ac))
