# Changelog

## [0.1.0-alpha.7](https://github.com/Cyenoch/takten/compare/@takten/transform@0.1.0-alpha.6...@takten/transform@0.1.0-alpha.7) (2026-12-29)


### Features

* ship spatial lighting, layered navigation, story and cinematic tools ([ed078b1](https://github.com/Cyenoch/takten/commit/ed078b1253bdcd37d7f768afe75d6b265c65fabd))

## [0.1.0-alpha.6](https://github.com/Cyenoch/takten/compare/@takten/transform@0.1.0-alpha.5...@takten/transform@0.1.0-alpha.6) (2026-12-28)


### Features

* **debug,render:** implement measure-spatial-frame-costs ([0b856ad](https://github.com/Cyenoch/takten/commit/0b856ad4602769b7151843104be48447a7852156))
* **ecs,transform,physics3d,net:** implement reduce-spatial-rollback-working-set ([f7b4963](https://github.com/Cyenoch/takten/commit/f7b4963a4959412da25e06da6555576f40c28f2b))
* **input,camera,render,replay,net:** implement record-spatial-pointer-and-camera-samples ([d93578b](https://github.com/Cyenoch/takten/commit/d93578b235503e42455bfd4744b4f9cb52b11125))
* **net,input,transform,frostline:** implement reconcile-local-input-and-presentation ([fcfc280](https://github.com/Cyenoch/takten/commit/fcfc280ec21a40727a1f388f7e33fa8cce02b2b8))
* **scene,build,editor:** implement compile-scene-presentation-bindings ([a48e8fe](https://github.com/Cyenoch/takten/commit/a48e8fe747734768e5e1f89e839406d6b9a1c21b))
* ship spatial rendering, deterministic movement and large-world builds ([6b4b94d](https://github.com/Cyenoch/takten/commit/6b4b94ddbad0bc9c0ddb25953765f6aeac2220e4))


### Bug Fixes

* stabilize editor and paired sessions and reduce visibility overhead ([d3223af](https://github.com/Cyenoch/takten/commit/d3223af76d8e9a104feac9653b3b503c45af783a))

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
