# Changelog

## [0.1.0-alpha.6](https://github.com/Cyenoch/takten/compare/@takten/physics3d-rapier@0.1.0-alpha.5...@takten/physics3d-rapier@0.1.0-alpha.6) (2026-12-31)


### Features

* reconcile local prediction, version scene saves and audit shipped game packages ([aec5969](https://github.com/Cyenoch/takten/commit/aec5969fd7956ac2419986f703b05b9f5777a43b))

## [0.1.0-alpha.5](https://github.com/Cyenoch/takten/compare/@takten/physics3d-rapier@0.1.0-alpha.4...@takten/physics3d-rapier@0.1.0-alpha.5) (2026-12-29)


### Features

* ship spatial lighting, layered navigation, story and cinematic tools ([ed078b1](https://github.com/Cyenoch/takten/commit/ed078b1253bdcd37d7f768afe75d6b265c65fabd))

## [0.1.0-alpha.4](https://github.com/Cyenoch/takten/compare/@takten/physics3d-rapier@0.1.0-alpha.3...@takten/physics3d-rapier@0.1.0-alpha.4) (2026-12-28)


### Features

* **audio,physics3d:** implement add-spatial-audio-acoustics-and-layers ([af54be3](https://github.com/Cyenoch/takten/commit/af54be3c38f1ae4e2677b79ce978699a677f1744))
* **debug,render:** implement measure-spatial-frame-costs ([0b856ad](https://github.com/Cyenoch/takten/commit/0b856ad4602769b7151843104be48447a7852156))
* **ecs,transform,physics3d,net:** implement reduce-spatial-rollback-working-set ([f7b4963](https://github.com/Cyenoch/takten/commit/f7b4963a4959412da25e06da6555576f40c28f2b))
* **net,math:** implement sample-authoritative-hit-history ([6da7c3b](https://github.com/Cyenoch/takten/commit/6da7c3b5bed3f6ca0ffbb649d58dc42a56bc6c1c))
* **net:** extend committed hit history with bounded subshape keys (2.3) ([a5694ec](https://github.com/Cyenoch/takten/commit/a5694ec47bf0cf7127a30180909084f985cdafde))
* **physics3d:** implement add-nonallocating-spatial-queries ([967e7d6](https://github.com/Cyenoch/takten/commit/967e7d66f45bfa4092c60250b7a2e8d9bb479b31))
* **physics3d:** implement predict-static-character-motion-3d ([dc50df7](https://github.com/Cyenoch/takten/commit/dc50df770026d5e244402799cc89e794bd998cca))
* **physics3d:** predict jumps, capsule resizing and velocity handoffs ([0a7e0c1](https://github.com/Cyenoch/takten/commit/0a7e0c1830e8ff5e958dc7d97e5c2ef2e4861115))
* **server,build:** implement prepare-scoped-game-rooms ([594ef82](https://github.com/Cyenoch/takten/commit/594ef8227998835df3486d111cf71849b182c6a5))
* ship spatial rendering, deterministic movement and large-world builds ([6b4b94d](https://github.com/Cyenoch/takten/commit/6b4b94ddbad0bc9c0ddb25953765f6aeac2220e4))


### Bug Fixes

* preserve view, motion and session state across retries ([5f32339](https://github.com/Cyenoch/takten/commit/5f3233991d4d7a0252e410f2a1f0e3eabb472f03))


### Performance Improvements

* **physics3d:** reuse static motor scratch across corrections ([7c8c6d7](https://github.com/Cyenoch/takten/commit/7c8c6d7c319b689a4ff0fbdbfdf42c7db1d0e8b5))

## [0.1.0-alpha.3](https://github.com/Cyenoch/takten/compare/@takten/physics3d-rapier@0.1.0-alpha.2...@takten/physics3d-rapier@0.1.0-alpha.3) (2026-12-24)


### Features

* integrate spatial gameplay, collision baking and 2D platform motion ([9d2a4aa](https://github.com/Cyenoch/takten/commit/9d2a4aa3c38ac3931d8c330427c13cbf5307918b))
* ship Frostline, Emberfall, the Takten website and voxel editing tools ([f534b1d](https://github.com/Cyenoch/takten/commit/f534b1de3834f69fda491df38de0ebf47bc3ab0c))

## [0.1.0-alpha.2](https://github.com/Cyenoch/takten/compare/@takten/physics3d-rapier@0.1.0-alpha.1...@takten/physics3d-rapier@0.1.0-alpha.2) (2026-12-23)


### Features

* **physics:** add deterministic 3D simulation and Rapier subpackages ([6496a15](https://github.com/Cyenoch/takten/commit/6496a15c43010a0b8b514ad4029d2105ffa28b64))


### Bug Fixes

* **physics:** enforce live constraints and consistent collision geometry ([8735f99](https://github.com/Cyenoch/takten/commit/8735f99f160d49fc45930dc117e74a784b809dcc))
