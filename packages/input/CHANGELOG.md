# Changelog

## [0.1.0-alpha.6](https://github.com/Cyenoch/takten/compare/@takten/input@0.1.0-alpha.5...@takten/input@0.1.0-alpha.6) (2026-12-30)


### Features

* expand 2D authoring, rendering and gameplay verification ([2d69351](https://github.com/Cyenoch/takten/commit/2d69351bb6ea2fb33a3c57adb325b380ddd4aa4f))
* expand 2D authoring, rendering and gameplay verification ([8e5ccce](https://github.com/Cyenoch/takten/commit/8e5ccce128fe987b77ddb9f5f25e1863b00064eb))

## [0.1.0-alpha.5](https://github.com/Cyenoch/takten/compare/@takten/input@0.1.0-alpha.4...@takten/input@0.1.0-alpha.5) (2026-12-28)


### Features

* **build,cli,server:** implement launch-local-room-peers ([cc72e59](https://github.com/Cyenoch/takten/commit/cc72e5971ec988cdcdbd9352647bb7cd3658b553))
* **debug,render:** implement measure-spatial-frame-costs ([0b856ad](https://github.com/Cyenoch/takten/commit/0b856ad4602769b7151843104be48447a7852156))
* **input,camera,render,replay,net:** implement record-spatial-pointer-and-camera-samples ([d93578b](https://github.com/Cyenoch/takten/commit/d93578b235503e42455bfd4744b4f9cb52b11125))
* **net,input,transform,frostline:** implement reconcile-local-input-and-presentation ([fcfc280](https://github.com/Cyenoch/takten/commit/fcfc280ec21a40727a1f388f7e33fa8cce02b2b8))
* ship spatial rendering, deterministic movement and large-world builds ([6b4b94d](https://github.com/Cyenoch/takten/commit/6b4b94ddbad0bc9c0ddb25953765f6aeac2220e4))

## [0.1.0-alpha.4](https://github.com/Cyenoch/takten/compare/@takten/input@0.1.0-alpha.3...@takten/input@0.1.0-alpha.4) (2026-12-22)


### ⚠ BREAKING CHANGES

* **render:** Narrow View by kind before using planar helpers. Custom RenderApi implementations must declare their spatial capability.

### Features

* **render:** add opt-in 3D rendering with Three.js and PixiJS ([e2816f2](https://github.com/Cyenoch/takten/commit/e2816f2e2220e25db262455369b33ed6c3945bd8))

## [0.1.0-alpha.3](https://github.com/Cyenoch/takten/compare/@takten/input@0.1.0-alpha.2...@takten/input@0.1.0-alpha.3) (2026-12-22)


### Features

* unify ECS authoring, project snapshots and replay across the editor and agent tools ([f87c8e6](https://github.com/Cyenoch/takten/commit/f87c8e6e36d6ffc6f585bf03584eb76b42b610f3))

## [0.1.0-alpha.2](https://github.com/Cyenoch/takten/compare/@takten/input@0.1.0-alpha.1...@takten/input@0.1.0-alpha.2) (2026-12-21)


### Bug Fixes

* **core-sim:** resolve all 12 core & simulation audit findings ([#18](https://github.com/Cyenoch/takten/issues/18)-1..[#18](https://github.com/Cyenoch/takten/issues/18)-12) ([e3b353a](https://github.com/Cyenoch/takten/commit/e3b353afb125561f9ecb034a2c892c40f84b2240))
