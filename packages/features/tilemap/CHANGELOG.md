# Changelog

## [0.1.0-alpha.4](https://github.com/Cyenoch/takten/compare/@takten/tilemap@0.1.0-alpha.3...@takten/tilemap@0.1.0-alpha.4) (2026-12-22)


### ⚠ BREAKING CHANGES

* **render:** Narrow View by kind before using planar helpers. Custom RenderApi implementations must declare their spatial capability.

### Features

* **render:** add opt-in 3D rendering with Three.js and PixiJS ([e2816f2](https://github.com/Cyenoch/takten/commit/e2816f2e2220e25db262455369b33ed6c3945bd8))

## [0.1.0-alpha.3](https://github.com/Cyenoch/takten/compare/@takten/tilemap@0.1.0-alpha.2...@takten/tilemap@0.1.0-alpha.3) (2026-12-22)


### Features

* unify ECS authoring, project snapshots and replay across the editor and agent tools ([f87c8e6](https://github.com/Cyenoch/takten/commit/f87c8e6e36d6ffc6f585bf03584eb76b42b610f3))

## [0.1.0-alpha.2](https://github.com/Cyenoch/takten/compare/@takten/tilemap@0.1.0-alpha.1...@takten/tilemap@0.1.0-alpha.2) (2026-12-21)


### Performance Improvements

* **aot:** optimize ECS, feature systems, and Box2D hot paths for Bun AOT ([943788e](https://github.com/Cyenoch/takten/commit/943788e297773547fad275c944e217fd010f01ac))
