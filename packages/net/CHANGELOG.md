# Changelog

## [0.1.0-alpha.6](https://github.com/Cyenoch/takten/compare/@takten/net@0.1.0-alpha.5...@takten/net@0.1.0-alpha.6) (2026-12-31)


### Features

* reconcile local prediction, version scene saves and audit shipped game packages ([aec5969](https://github.com/Cyenoch/takten/commit/aec5969fd7956ac2419986f703b05b9f5777a43b))

## [0.1.0-alpha.5](https://github.com/Cyenoch/takten/compare/@takten/net@0.1.0-alpha.4...@takten/net@0.1.0-alpha.5) (2026-12-30)


### Features

* Measure correction steps and duration during profiling and remove BigInt literals from the network codec. ([8e5ccce](https://github.com/Cyenoch/takten/commit/8e5ccce128fe987b77ddb9f5f25e1863b00064eb))

## [0.1.0-alpha.4](https://github.com/Cyenoch/takten/compare/@takten/net@0.1.0-alpha.3...@takten/net@0.1.0-alpha.4) (2026-12-28)


### Features

* **build,cli,server:** implement launch-local-room-peers ([cc72e59](https://github.com/Cyenoch/takten/commit/cc72e5971ec988cdcdbd9352647bb7cd3658b553))
* **debug,render:** implement measure-spatial-frame-costs ([0b856ad](https://github.com/Cyenoch/takten/commit/0b856ad4602769b7151843104be48447a7852156))
* **ecs,transform,physics3d,net:** implement reduce-spatial-rollback-working-set ([f7b4963](https://github.com/Cyenoch/takten/commit/f7b4963a4959412da25e06da6555576f40c28f2b))
* **input,camera,render,replay,net:** implement record-spatial-pointer-and-camera-samples ([d93578b](https://github.com/Cyenoch/takten/commit/d93578b235503e42455bfd4744b4f9cb52b11125))
* **net,input,transform,frostline:** implement reconcile-local-input-and-presentation ([fcfc280](https://github.com/Cyenoch/takten/commit/fcfc280ec21a40727a1f388f7e33fa8cce02b2b8))
* **net,math:** implement sample-authoritative-hit-history ([6da7c3b](https://github.com/Cyenoch/takten/commit/6da7c3b5bed3f6ca0ffbb649d58dc42a56bc6c1c))
* **net,server,api-client,platform,frostline:** implement bound-room-transport-and-recovery ([5935dbe](https://github.com/Cyenoch/takten/commit/5935dbe7add8451d235bd29f384ba893c0ad4a65))
* **net,server,build,cli:** implement declare-predicted-worlds and replicate-authoritative-player-inputs ([ecc94ad](https://github.com/Cyenoch/takten/commit/ecc94ad8381a60edb1990ee04fc32902ba4b1e0e))
* **net:** extend committed hit history with bounded subshape keys (2.3) ([a5694ec](https://github.com/Cyenoch/takten/commit/a5694ec47bf0cf7127a30180909084f985cdafde))
* **server,api-client,build,cli,frostline:** implement configure-room-regions-and-tickets and serve-bundled-room-games ([5d4c4e5](https://github.com/Cyenoch/takten/commit/5d4c4e5f2d67c29bfe112d09330ac4a4b6725b1b))
* **server,build:** implement prepare-scoped-game-rooms ([594ef82](https://github.com/Cyenoch/takten/commit/594ef8227998835df3486d111cf71849b182c6a5))
* **server,net,core:** implement discipline-authoritative-room-ticks ([2200935](https://github.com/Cyenoch/takten/commit/22009350ca6578d002fb8f51dca715e346065b2d))
* **server,net,physics3d:** implement commit-authenticated-room-seats and seat-scoped motor claims (2.1, 2.2) ([302c8a4](https://github.com/Cyenoch/takten/commit/302c8a4d46268827f7817a1734d07c3b170fbb6e))
* ship spatial rendering, deterministic movement and large-world builds ([6b4b94d](https://github.com/Cyenoch/takten/commit/6b4b94ddbad0bc9c0ddb25953765f6aeac2220e4))


### Bug Fixes

* preserve view, motion and session state across retries ([5f32339](https://github.com/Cyenoch/takten/commit/5f3233991d4d7a0252e410f2a1f0e3eabb472f03))

## [0.1.0-alpha.3](https://github.com/Cyenoch/takten/compare/@takten/net@0.1.0-alpha.2...@takten/net@0.1.0-alpha.3) (2026-12-23)


### Features

* **physics:** add deterministic 3D simulation and Rapier subpackages ([6496a15](https://github.com/Cyenoch/takten/commit/6496a15c43010a0b8b514ad4029d2105ffa28b64))

## [0.1.0-alpha.2](https://github.com/Cyenoch/takten/compare/@takten/net@0.1.0-alpha.1...@takten/net@0.1.0-alpha.2) (2026-12-21)


### Bug Fixes

* **server,net,api-client,relay:** harden Cloudflare runtime, room admission, RPC budgets, split coordinator, and S3 SigV4 ([8c3752b](https://github.com/Cyenoch/takten/commit/8c3752b95b796b5961ef675a2deaf4964942e60a))
