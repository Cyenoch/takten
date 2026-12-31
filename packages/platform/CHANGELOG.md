# Changelog

## [0.1.0-alpha.12](https://github.com/Cyenoch/takten/compare/@takten/platform@0.1.0-alpha.11...@takten/platform@0.1.0-alpha.12) (2026-12-31)


### Features

* **render:** integrate spatial lighting, streaming and per-view rendering ([f81418a](https://github.com/Cyenoch/takten/commit/f81418acfeda2cd07a1265d0201ba01d6a5b738e))
* **render:** integrate spatial lighting, streaming and per-view rendering ([c0c1183](https://github.com/Cyenoch/takten/commit/c0c1183c01e575e61ca2029ce6acb7fe41351a2c))

## [0.1.0-alpha.11](https://github.com/Cyenoch/takten/compare/@takten/platform@0.1.0-alpha.10...@takten/platform@0.1.0-alpha.11) (2026-12-30)


### Bug Fixes

* Share storage handles within each mini-game host and support both image event and callback APIs. ([8e5ccce](https://github.com/Cyenoch/takten/commit/8e5ccce128fe987b77ddb9f5f25e1863b00064eb))

## [0.1.0-alpha.10](https://github.com/Cyenoch/takten/compare/@takten/platform@0.1.0-alpha.9...@takten/platform@0.1.0-alpha.10) (2026-12-29)


### Features

* ship spatial lighting, layered navigation, story and cinematic tools ([ed078b1](https://github.com/Cyenoch/takten/commit/ed078b1253bdcd37d7f768afe75d6b265c65fabd))

## [0.1.0-alpha.9](https://github.com/Cyenoch/takten/compare/@takten/platform@0.1.0-alpha.8...@takten/platform@0.1.0-alpha.9) (2026-12-28)


### Features

* **build,cli,server:** implement launch-local-room-peers ([cc72e59](https://github.com/Cyenoch/takten/commit/cc72e5971ec988cdcdbd9352647bb7cd3658b553))
* **debug,render:** implement measure-spatial-frame-costs ([0b856ad](https://github.com/Cyenoch/takten/commit/0b856ad4602769b7151843104be48447a7852156))
* **net,server,api-client,platform,frostline:** implement bound-room-transport-and-recovery ([5935dbe](https://github.com/Cyenoch/takten/commit/5935dbe7add8451d235bd29f384ba893c0ad4a65))
* **platform,render,render-pixi:** guard web Ctrl game shortcuts, fullscreen keyboard lock, preventUnload, and optional SurfaceProgram wgsl ([3083de0](https://github.com/Cyenoch/takten/commit/3083de07f9765619dfae10943a4cd3039827195f))
* **render,graphics3d,assets,scene,audio:** implement core stream-spatial-environments-and-lods ([#16](https://github.com/Cyenoch/takten/issues/16)) ([82740f1](https://github.com/Cyenoch/takten/commit/82740f125ae47dbb14fd5881c5ec59058b54d058))
* **server,api-client,build,cli,frostline:** implement configure-room-regions-and-tickets and serve-bundled-room-games ([5d4c4e5](https://github.com/Cyenoch/takten/commit/5d4c4e5f2d67c29bfe112d09330ac4a4b6725b1b))
* **server,net,core:** implement discipline-authoritative-room-ticks ([2200935](https://github.com/Cyenoch/takten/commit/22009350ca6578d002fb8f51dca715e346065b2d))
* ship spatial rendering, deterministic movement and large-world builds ([6b4b94d](https://github.com/Cyenoch/takten/commit/6b4b94ddbad0bc9c0ddb25953765f6aeac2220e4))


### Bug Fixes

* preserve view, motion and session state across retries ([5f32339](https://github.com/Cyenoch/takten/commit/5f3233991d4d7a0252e410f2a1f0e3eabb472f03))

## [0.1.0-alpha.8](https://github.com/Cyenoch/takten/compare/@takten/platform@0.1.0-alpha.7...@takten/platform@0.1.0-alpha.8) (2026-12-24)


### Features

* integrate spatial gameplay, collision baking and 2D platform motion ([9d2a4aa](https://github.com/Cyenoch/takten/commit/9d2a4aa3c38ac3931d8c330427c13cbf5307918b))
* ship Frostline, Emberfall, the Takten website and voxel editing tools ([f534b1d](https://github.com/Cyenoch/takten/commit/f534b1de3834f69fda491df38de0ebf47bc3ab0c))

## [0.1.0-alpha.7](https://github.com/Cyenoch/takten/compare/@takten/platform@0.1.0-alpha.6...@takten/platform@0.1.0-alpha.7) (2026-12-23)


### Features

* add voxel modeling and 3D animation authoring ([e0bce65](https://github.com/Cyenoch/takten/commit/e0bce65ac58c6886d8fd72a960f43fd36f6fb42b))
* **physics:** add deterministic 3D simulation and Rapier subpackages ([6496a15](https://github.com/Cyenoch/takten/commit/6496a15c43010a0b8b514ad4029d2105ffa28b64))

## [0.1.0-alpha.6](https://github.com/Cyenoch/takten/compare/@takten/platform@0.1.0-alpha.5...@takten/platform@0.1.0-alpha.6) (2026-12-22)


### Bug Fixes

* **admin:** preserve the request origin for WebKit writes ([40043b8](https://github.com/Cyenoch/takten/commit/40043b8f57e95891242f39eb68a754f30ae4231d))

## [0.1.0-alpha.5](https://github.com/Cyenoch/takten/compare/@takten/platform@0.1.0-alpha.4...@takten/platform@0.1.0-alpha.5) (2026-12-22)


### Features

* ship a project-owned game admin console and standalone web client ([d695afb](https://github.com/Cyenoch/takten/commit/d695afb5cfe98eb4edeab752f75369b6def81a36))

## [0.1.0-alpha.4](https://github.com/Cyenoch/takten/compare/@takten/platform@0.1.0-alpha.3...@takten/platform@0.1.0-alpha.4) (2026-12-21)


### Bug Fixes

* **core-sim:** resolve all 12 core & simulation audit findings ([#18](https://github.com/Cyenoch/takten/issues/18)-1..[#18](https://github.com/Cyenoch/takten/issues/18)-12) ([e3b353a](https://github.com/Cyenoch/takten/commit/e3b353afb125561f9ecb034a2c892c40f84b2240))
* **render,audio,native-host:** remediate rendering, audio, and FFI audit findings ([016de38](https://github.com/Cyenoch/takten/commit/016de38c8c95740ebe5149f1b0b043040d17dff8))

## [0.1.0-alpha.3](https://github.com/Cyenoch/takten/compare/@takten/platform@0.1.0-alpha.2...@takten/platform@0.1.0-alpha.3) (2026-12-21)


### Features

* **build:** modernize default start screen, declarative customization, and built-in Takten icons ([6239eae](https://github.com/Cyenoch/takten/commit/6239eae95c7e23e4aaef69a031f32e38a7526e23))

## [0.1.0-alpha.2](https://github.com/Cyenoch/takten/compare/@takten/platform@0.1.0-alpha.1...@takten/platform@0.1.0-alpha.2) (2026-12-21)


### Features

* **cloudflare:** add Cloudflare Workers target, precompiled WASM, and portable server runtime ([ca7376c](https://github.com/Cyenoch/takten/commit/ca7376c8bc82e64c130f83da6aebc9e5ee4b23da))
* **native:** add pure-Rust sdl3+wgpu native host, render/audio backends, and native desktop target ([898d188](https://github.com/Cyenoch/takten/commit/898d1880a85b15a569f13cbb00c788222f993177))
* **render-native:** add offscreen RenderTarget for fullscreen PostShader and PrefabPortrait baking ([d6c291e](https://github.com/Cyenoch/takten/commit/d6c291edff81e6ab283018f8a6b6c9c9e2a84b39))


### Bug Fixes

* **release:** update publishable package count to 59 and isolate process typing in platform/native ([85012bf](https://github.com/Cyenoch/takten/commit/85012bfa4e4c308f1ced466cb19f349f80e4196e))
