# Changelog

## [0.1.0-alpha.5](https://github.com/Cyenoch/takten/compare/@takten/debug@0.1.0-alpha.4...@takten/debug@0.1.0-alpha.5) (2026-12-30)


### Features

* expand 2D authoring, rendering and gameplay verification ([2d69351](https://github.com/Cyenoch/takten/commit/2d69351bb6ea2fb33a3c57adb325b380ddd4aa4f))
* expand 2D authoring, rendering and gameplay verification ([8e5ccce](https://github.com/Cyenoch/takten/commit/8e5ccce128fe987b77ddb9f5f25e1863b00064eb))

## [0.1.0-alpha.4](https://github.com/Cyenoch/takten/compare/@takten/debug@0.1.0-alpha.3...@takten/debug@0.1.0-alpha.4) (2026-12-28)


### Features

* **debug,render:** implement measure-spatial-frame-costs ([0b856ad](https://github.com/Cyenoch/takten/commit/0b856ad4602769b7151843104be48447a7852156))
* **ecs,transform,physics3d,net:** implement reduce-spatial-rollback-working-set ([f7b4963](https://github.com/Cyenoch/takten/commit/f7b4963a4959412da25e06da6555576f40c28f2b))
* **render,graphics3d,render-pixi:** implement retain-spatial-view-resources ([1c3c520](https://github.com/Cyenoch/takten/commit/1c3c520340aeb469046efb422318e400eada7fbb))
* ship spatial rendering, deterministic movement and large-world builds ([6b4b94d](https://github.com/Cyenoch/takten/commit/6b4b94ddbad0bc9c0ddb25953765f6aeac2220e4))

## [0.1.0-alpha.3](https://github.com/Cyenoch/takten/compare/@takten/debug@0.1.0-alpha.2...@takten/debug@0.1.0-alpha.3) (2026-12-22)


### ⚠ BREAKING CHANGES

* **render:** Narrow View by kind before using planar helpers. Custom RenderApi implementations must declare their spatial capability.

### Features

* **render:** add opt-in 3D rendering with Three.js and PixiJS ([e2816f2](https://github.com/Cyenoch/takten/commit/e2816f2e2220e25db262455369b33ed6c3945bd8))

## [0.1.0-alpha.2](https://github.com/Cyenoch/takten/compare/@takten/debug@0.1.0-alpha.1...@takten/debug@0.1.0-alpha.2) (2026-12-22)


### Features

* unify ECS authoring, project snapshots and replay across the editor and agent tools ([f87c8e6](https://github.com/Cyenoch/takten/commit/f87c8e6e36d6ffc6f585bf03584eb76b42b610f3))
