# Changelog

## [0.1.0-alpha.8](https://github.com/Cyenoch/takten/compare/@takten/tilemap@0.1.0-alpha.7...@takten/tilemap@0.1.0-alpha.8) (2026-12-30)


### Features

* preserve 2D artwork and bindings across import and recovery ([7d7d188](https://github.com/Cyenoch/takten/commit/7d7d1883894e0eb2e97833bf8945e0177cce8259))

## [0.1.0-alpha.7](https://github.com/Cyenoch/takten/compare/@takten/tilemap@0.1.0-alpha.6...@takten/tilemap@0.1.0-alpha.7) (2026-12-30)


### Features

* Protect imported layers with explicit overrides and detachment. Keep finite navigation grids aligned with map edits. ([8e5ccce](https://github.com/Cyenoch/takten/commit/8e5ccce128fe987b77ddb9f5f25e1863b00064eb))

## [0.1.0-alpha.6](https://github.com/Cyenoch/takten/compare/@takten/tilemap@0.1.0-alpha.5...@takten/tilemap@0.1.0-alpha.6) (2026-12-28)


### Features

* **debug,render:** implement measure-spatial-frame-costs ([0b856ad](https://github.com/Cyenoch/takten/commit/0b856ad4602769b7151843104be48447a7852156))

## [0.1.0-alpha.5](https://github.com/Cyenoch/takten/compare/@takten/tilemap@0.1.0-alpha.4...@takten/tilemap@0.1.0-alpha.5) (2026-12-24)


### Features

* integrate spatial gameplay, collision baking and 2D platform motion ([9d2a4aa](https://github.com/Cyenoch/takten/commit/9d2a4aa3c38ac3931d8c330427c13cbf5307918b))
* **vfx:** ship programmable particle systems and Glass Guardian ([791427e](https://github.com/Cyenoch/takten/commit/791427e14de9e8a408cb051f081b73770ef45b5d))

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
