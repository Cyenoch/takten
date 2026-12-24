# Changelog

## [0.1.0-alpha.5](https://github.com/Cyenoch/takten/compare/@takten/transform@0.1.0-alpha.4...@takten/transform@0.1.0-alpha.5) (2026-12-24)


### Features

* integrate spatial gameplay, collision baking and 2D platform motion ([9d2a4aa](https://github.com/Cyenoch/takten/commit/9d2a4aa3c38ac3931d8c330427c13cbf5307918b))

## [0.1.0-alpha.4](https://github.com/Cyenoch/takten/compare/@takten/transform@0.1.0-alpha.3...@takten/transform@0.1.0-alpha.4) (2026-12-23)


### Features

* **physics:** add deterministic 3D simulation and Rapier subpackages ([6496a15](https://github.com/Cyenoch/takten/commit/6496a15c43010a0b8b514ad4029d2105ffa28b64))

## [0.1.0-alpha.3](https://github.com/Cyenoch/takten/compare/@takten/transform@0.1.0-alpha.2...@takten/transform@0.1.0-alpha.3) (2026-12-22)


### ⚠ BREAKING CHANGES

* **render:** Narrow View by kind before using planar helpers. Custom RenderApi implementations must declare their spatial capability.

### Features

* **render:** add opt-in 3D rendering with Three.js and PixiJS ([e2816f2](https://github.com/Cyenoch/takten/commit/e2816f2e2220e25db262455369b33ed6c3945bd8))

## [0.1.0-alpha.2](https://github.com/Cyenoch/takten/compare/@takten/transform@0.1.0-alpha.1...@takten/transform@0.1.0-alpha.2) (2026-12-21)


### Performance Improvements

* **aot:** optimize ECS, feature systems, and Box2D hot paths for Bun AOT ([943788e](https://github.com/Cyenoch/takten/commit/943788e297773547fad275c944e217fd010f01ac))
