# Changelog

## [0.1.0-alpha.13](https://github.com/Cyenoch/takten/compare/@takten/tools-host@0.1.0-alpha.12...@takten/tools-host@0.1.0-alpha.13) (2026-12-30)


### Features

* preserve 2D artwork and bindings across import and recovery ([7d7d188](https://github.com/Cyenoch/takten/commit/7d7d1883894e0eb2e97833bf8945e0177cce8259))

## [0.1.0-alpha.12](https://github.com/Cyenoch/takten/compare/@takten/tools-host@0.1.0-alpha.11...@takten/tools-host@0.1.0-alpha.12) (2026-12-30)


### Bug Fixes

* Keep watching for follow-up saves when a rescan detects changes before native file notifications arrive. ([8e5ccce](https://github.com/Cyenoch/takten/commit/8e5ccce128fe987b77ddb9f5f25e1863b00064eb))

## [0.1.0-alpha.11](https://github.com/Cyenoch/takten/compare/@takten/tools-host@0.1.0-alpha.10...@takten/tools-host@0.1.0-alpha.11) (2026-12-29)


### Features

* ship spatial lighting, layered navigation, story and cinematic tools ([ed078b1](https://github.com/Cyenoch/takten/commit/ed078b1253bdcd37d7f768afe75d6b265c65fabd))

## [0.1.0-alpha.10](https://github.com/Cyenoch/takten/compare/@takten/tools-host@0.1.0-alpha.9...@takten/tools-host@0.1.0-alpha.10) (2026-12-28)


### Features

* **build,cli,server:** implement launch-local-room-peers ([cc72e59](https://github.com/Cyenoch/takten/commit/cc72e5971ec988cdcdbd9352647bb7cd3658b553))
* **build,cli:** implement audit-target-specific-game-budgets ([4bb1e25](https://github.com/Cyenoch/takten/commit/4bb1e25738f6f7fa8aa10f184a051e8c8cbc4b3d))
* **net,server,build,cli:** implement declare-predicted-worlds and replicate-authoritative-player-inputs ([ecc94ad](https://github.com/Cyenoch/takten/commit/ecc94ad8381a60edb1990ee04fc32902ba4b1e0e))
* **scene,build,editor:** implement compile-scene-presentation-bindings ([a48e8fe](https://github.com/Cyenoch/takten/commit/a48e8fe747734768e5e1f89e839406d6b9a1c21b))
* **server,api-client,build,cli,frostline:** implement configure-room-regions-and-tickets and serve-bundled-room-games ([5d4c4e5](https://github.com/Cyenoch/takten/commit/5d4c4e5f2d67c29bfe112d09330ac4a4b6725b1b))
* ship spatial rendering, deterministic movement and large-world builds ([6b4b94d](https://github.com/Cyenoch/takten/commit/6b4b94ddbad0bc9c0ddb25953765f6aeac2220e4))


### Bug Fixes

* compile fresh projects with the generated TypeScript configuration ([4db6071](https://github.com/Cyenoch/takten/commit/4db6071c950fa445650750f460163d04db66a1f8))
* stabilize editor and paired sessions and reduce visibility overhead ([d3223af](https://github.com/Cyenoch/takten/commit/d3223af76d8e9a104feac9653b3b503c45af783a))

## [0.1.0-alpha.9](https://github.com/Cyenoch/takten/compare/@takten/tools-host@0.1.0-alpha.8...@takten/tools-host@0.1.0-alpha.9) (2026-12-24)


### Features

* integrate spatial gameplay, collision baking and 2D platform motion ([9d2a4aa](https://github.com/Cyenoch/takten/commit/9d2a4aa3c38ac3931d8c330427c13cbf5307918b))
* ship Frostline, Emberfall, the Takten website and voxel editing tools ([f534b1d](https://github.com/Cyenoch/takten/commit/f534b1de3834f69fda491df38de0ebf47bc3ab0c))
* **vfx:** ship programmable particle systems and Glass Guardian ([791427e](https://github.com/Cyenoch/takten/commit/791427e14de9e8a408cb051f081b73770ef45b5d))

## [0.1.0-alpha.8](https://github.com/Cyenoch/takten/compare/@takten/tools-host@0.1.0-alpha.7...@takten/tools-host@0.1.0-alpha.8) (2026-12-23)


### Features

* add voxel modeling and 3D animation authoring ([e0bce65](https://github.com/Cyenoch/takten/commit/e0bce65ac58c6886d8fd72a960f43fd36f6fb42b))
* launch the native Takten editor from npm with verified desktop bundles ([d16f174](https://github.com/Cyenoch/takten/commit/d16f17491576ae01b94da320b8af1fbc49fae566))

## [0.1.0-alpha.7](https://github.com/Cyenoch/takten/compare/@takten/tools-host@0.1.0-alpha.6...@takten/tools-host@0.1.0-alpha.7) (2026-12-22)


### ⚠ BREAKING CHANGES

* **render:** Narrow View by kind before using planar helpers. Custom RenderApi implementations must declare their spatial capability.

### Features

* **render:** add opt-in 3D rendering with Three.js and PixiJS ([e2816f2](https://github.com/Cyenoch/takten/commit/e2816f2e2220e25db262455369b33ed6c3945bd8))

## [0.1.0-alpha.6](https://github.com/Cyenoch/takten/compare/@takten/tools-host@0.1.0-alpha.5...@takten/tools-host@0.1.0-alpha.6) (2026-12-22)


### Features

* unify ECS authoring, project snapshots and replay across the editor and agent tools ([f87c8e6](https://github.com/Cyenoch/takten/commit/f87c8e6e36d6ffc6f585bf03584eb76b42b610f3))

## [0.1.0-alpha.5](https://github.com/Cyenoch/takten/compare/@takten/tools-host@0.1.0-alpha.4...@takten/tools-host@0.1.0-alpha.5) (2026-12-21)


### Bug Fixes

* **tools-host,session:** publish canonical containedFs/loopbackHttp subpaths and BOM-safe session fixes ([3488a0f](https://github.com/Cyenoch/takten/commit/3488a0f3916f24660dae8c210a2ee297f9bbdb88))

## [0.1.0-alpha.4](https://github.com/Cyenoch/takten/compare/@takten/tools-host@0.1.0-alpha.3...@takten/tools-host@0.1.0-alpha.4) (2026-12-21)


### Features

* **build:** modernize default start screen, declarative customization, and built-in Takten icons ([6239eae](https://github.com/Cyenoch/takten/commit/6239eae95c7e23e4aaef69a031f32e38a7526e23))

## [0.1.0-alpha.3](https://github.com/Cyenoch/takten/compare/@takten/tools-host@0.1.0-alpha.2...@takten/tools-host@0.1.0-alpha.3) (2026-12-21)


### Features

* **cloudflare:** add Cloudflare Workers target, precompiled WASM, and portable server runtime ([ca7376c](https://github.com/Cyenoch/takten/commit/ca7376c8bc82e64c130f83da6aebc9e5ee4b23da))


### Bug Fixes

* **cloudflare:** resolve DO platform/admission/hibernation, D1 transactions, portable server subpaths, and Wrangler migrations ([9cbaedd](https://github.com/Cyenoch/takten/commit/9cbaedde7c75974f0da7168a3cfa698e392e4123))
* **deps:** upgrade Bun to 1.5.0 and migrate toolchain ([684e4e6](https://github.com/Cyenoch/takten/commit/684e4e6cf4c8227888e13a83f86ecd2df9888973))

## [0.1.0-alpha.2](https://github.com/Cyenoch/takten/compare/@takten/tools-host@0.1.0-alpha.1...@takten/tools-host@0.1.0-alpha.2) (2026-12-18)


### Bug Fixes

* **ci:** resolve 5 CI failures across lsp, editor, cli serve, and release tests ([d55c019](https://github.com/Cyenoch/takten/commit/d55c019296bf52173f951f654711917b58316f9e))
* **deps:** upgrade typescript to 7.1.2 ([f0aa1e6](https://github.com/Cyenoch/takten/commit/f0aa1e60cd252e780b72bbd5486347722a7bf0ae))
* **lsp:** catch async stdin write/flush rejections and balance checkProject shards ([18c3a29](https://github.com/Cyenoch/takten/commit/18c3a29da0d386d4e22db6eebe16ae70589bdf08))
