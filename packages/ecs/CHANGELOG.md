# Changelog

## [0.1.0-alpha.7](https://github.com/Cyenoch/takten/compare/@takten/ecs@0.1.0-alpha.6...@takten/ecs@0.1.0-alpha.7) (2026-12-29)


### Features

* ship spatial lighting, layered navigation, story and cinematic tools ([ed078b1](https://github.com/Cyenoch/takten/commit/ed078b1253bdcd37d7f768afe75d6b265c65fabd))


### Bug Fixes

* prepare committed model drivers before sampling step input ([1826107](https://github.com/Cyenoch/takten/commit/18261073783be7992d4bf0b27430c18d68c5dafd))
* rebuild restored animation layers and protect committed save chunks ([c09f0ca](https://github.com/Cyenoch/takten/commit/c09f0ca228b49b7aa02e23b72279c42f8f67150d))

## [0.1.0-alpha.6](https://github.com/Cyenoch/takten/compare/@takten/ecs@0.1.0-alpha.5...@takten/ecs@0.1.0-alpha.6) (2026-12-28)


### Features

* **debug,render:** implement measure-spatial-frame-costs ([0b856ad](https://github.com/Cyenoch/takten/commit/0b856ad4602769b7151843104be48447a7852156))
* **ecs,transform,physics3d,net:** implement reduce-spatial-rollback-working-set ([f7b4963](https://github.com/Cyenoch/takten/commit/f7b4963a4959412da25e06da6555576f40c28f2b))
* **input,camera,render,replay,net:** implement record-spatial-pointer-and-camera-samples ([d93578b](https://github.com/Cyenoch/takten/commit/d93578b235503e42455bfd4744b4f9cb52b11125))
* **scene,build,editor:** implement compile-scene-presentation-bindings ([a48e8fe](https://github.com/Cyenoch/takten/commit/a48e8fe747734768e5e1f89e839406d6b9a1c21b))
* ship spatial rendering, deterministic movement and large-world builds ([6b4b94d](https://github.com/Cyenoch/takten/commit/6b4b94ddbad0bc9c0ddb25953765f6aeac2220e4))

## [0.1.0-alpha.5](https://github.com/Cyenoch/takten/compare/@takten/ecs@0.1.0-alpha.4...@takten/ecs@0.1.0-alpha.5) (2026-12-23)


### Features

* **physics:** add deterministic 3D simulation and Rapier subpackages ([6496a15](https://github.com/Cyenoch/takten/commit/6496a15c43010a0b8b514ad4029d2105ffa28b64))

## [0.1.0-alpha.4](https://github.com/Cyenoch/takten/compare/@takten/ecs@0.1.0-alpha.3...@takten/ecs@0.1.0-alpha.4) (2026-12-22)


### Features

* unify ECS authoring, project snapshots and replay across the editor and agent tools ([f87c8e6](https://github.com/Cyenoch/takten/commit/f87c8e6e36d6ffc6f585bf03584eb76b42b610f3))

## [0.1.0-alpha.3](https://github.com/Cyenoch/takten/compare/@takten/ecs@0.1.0-alpha.2...@takten/ecs@0.1.0-alpha.3) (2026-12-21)


### Bug Fixes

* **core-sim:** resolve all 12 core & simulation audit findings ([#18](https://github.com/Cyenoch/takten/issues/18)-1..[#18](https://github.com/Cyenoch/takten/issues/18)-12) ([e3b353a](https://github.com/Cyenoch/takten/commit/e3b353afb125561f9ecb034a2c892c40f84b2240))

## [0.1.0-alpha.2](https://github.com/Cyenoch/takten/compare/@takten/ecs@0.1.0-alpha.1...@takten/ecs@0.1.0-alpha.2) (2026-12-21)


### Bug Fixes

* **deps:** upgrade Bun to 1.5.0 and migrate toolchain ([684e4e6](https://github.com/Cyenoch/takten/commit/684e4e6cf4c8227888e13a83f86ecd2df9888973))


### Performance Improvements

* **aot:** optimize ECS, feature systems, and Box2D hot paths for Bun AOT ([943788e](https://github.com/Cyenoch/takten/commit/943788e297773547fad275c944e217fd010f01ac))
