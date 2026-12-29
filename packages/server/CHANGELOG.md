# Changelog

## [0.1.0-alpha.6](https://github.com/Cyenoch/takten/compare/@takten/server@0.1.0-alpha.5...@takten/server@0.1.0-alpha.6) (2026-12-29)


### Bug Fixes

* measure rollback network timing independently of simulation ticks ([68dac52](https://github.com/Cyenoch/takten/commit/68dac52b60d903dba15097ace9224037a2024947))

## [0.1.0-alpha.5](https://github.com/Cyenoch/takten/compare/@takten/server@0.1.0-alpha.4...@takten/server@0.1.0-alpha.5) (2026-12-28)


### Features

* **build,cli,server:** implement launch-local-room-peers ([cc72e59](https://github.com/Cyenoch/takten/commit/cc72e5971ec988cdcdbd9352647bb7cd3658b553))
* **build,cli,server:** implement package-bundled-room-containers ([87d7804](https://github.com/Cyenoch/takten/commit/87d7804b9da78e5db16d0cd0fed21744b5e54cbd))
* **net,server,api-client,platform,frostline:** implement bound-room-transport-and-recovery ([5935dbe](https://github.com/Cyenoch/takten/commit/5935dbe7add8451d235bd29f384ba893c0ad4a65))
* **net,server,build,cli:** implement declare-predicted-worlds and replicate-authoritative-player-inputs ([ecc94ad](https://github.com/Cyenoch/takten/commit/ecc94ad8381a60edb1990ee04fc32902ba4b1e0e))
* **server,api-client,build,cli,frostline:** implement configure-room-regions-and-tickets and serve-bundled-room-games ([5d4c4e5](https://github.com/Cyenoch/takten/commit/5d4c4e5f2d67c29bfe112d09330ac4a4b6725b1b))
* **server,build:** implement prepare-scoped-game-rooms ([594ef82](https://github.com/Cyenoch/takten/commit/594ef8227998835df3486d111cf71849b182c6a5))
* **server,net,core:** implement discipline-authoritative-room-ticks ([2200935](https://github.com/Cyenoch/takten/commit/22009350ca6578d002fb8f51dca715e346065b2d))
* **server,net,physics3d:** implement commit-authenticated-room-seats and seat-scoped motor claims (2.1, 2.2) ([302c8a4](https://github.com/Cyenoch/takten/commit/302c8a4d46268827f7817a1734d07c3b170fbb6e))
* ship spatial rendering, deterministic movement and large-world builds ([6b4b94d](https://github.com/Cyenoch/takten/commit/6b4b94ddbad0bc9c0ddb25953765f6aeac2220e4))

## [0.1.0-alpha.4](https://github.com/Cyenoch/takten/compare/@takten/server@0.1.0-alpha.3...@takten/server@0.1.0-alpha.4) (2026-12-22)


### Features

* **server:** support typed Drizzle queries over Effect SQL ([aa75a0b](https://github.com/Cyenoch/takten/commit/aa75a0b103cc7ba3be9c8b0c785ebd7ef0117296))
* ship a project-owned game admin console and standalone web client ([d695afb](https://github.com/Cyenoch/takten/commit/d695afb5cfe98eb4edeab752f75369b6def81a36))


### Bug Fixes

* preserve ledger history and enforce admin contract boundaries ([464ceed](https://github.com/Cyenoch/takten/commit/464ceedf2482905fdd55c462b803557804e7329e))
* **server:** enforce atomic database and object storage operations ([a5f3091](https://github.com/Cyenoch/takten/commit/a5f309154d1c0a407049dcd38926b63df6155a8f))

## [0.1.0-alpha.3](https://github.com/Cyenoch/takten/compare/@takten/server@0.1.0-alpha.2...@takten/server@0.1.0-alpha.3) (2026-12-21)


### Bug Fixes

* **server,net,api-client,relay:** harden Cloudflare runtime, room admission, RPC budgets, split coordinator, and S3 SigV4 ([8c3752b](https://github.com/Cyenoch/takten/commit/8c3752b95b796b5961ef675a2deaf4964942e60a))

## [0.1.0-alpha.2](https://github.com/Cyenoch/takten/compare/@takten/server@0.1.0-alpha.1...@takten/server@0.1.0-alpha.2) (2026-12-21)


### Features

* add Bun 1.5 AOT server builds and WebSocket backpressure ([b37b0ca](https://github.com/Cyenoch/takten/commit/b37b0cae5c8d9b22a4c0a251710da7b10a122417))
* **cloudflare:** add Cloudflare Workers target, precompiled WASM, and portable server runtime ([ca7376c](https://github.com/Cyenoch/takten/commit/ca7376c8bc82e64c130f83da6aebc9e5ee4b23da))


### Bug Fixes

* **cloudflare:** resolve DO platform/admission/hibernation, D1 transactions, portable server subpaths, and Wrangler migrations ([9cbaedd](https://github.com/Cyenoch/takten/commit/9cbaedde7c75974f0da7168a3cfa698e392e4123))
* **cloudflare:** route exact prefix paths in run_worker_first, scope fullstack browser checks to public/, and export tickets from @takten/server/cloudflare ([9d761e7](https://github.com/Cyenoch/takten/commit/9d761e7a44cf794dbbb19825756585ecad725d37))
* **deps:** upgrade Bun to 1.5.0 and migrate toolchain ([684e4e6](https://github.com/Cyenoch/takten/commit/684e4e6cf4c8227888e13a83f86ecd2df9888973))
