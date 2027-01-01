# Changelog

## [0.1.0-alpha.16](https://github.com/Cyenoch/takten/compare/@takten/cli@0.1.0-alpha.15...@takten/cli@0.1.0-alpha.16) (2027-01-01)


### Features

* **cli:** guide game authors toward canvas UI ([7b93498](https://github.com/Cyenoch/takten/commit/7b93498d62d1be730c25e620f5fcba452302302f))
* **cli:** guide game authors toward canvas UI ([66fff0a](https://github.com/Cyenoch/takten/commit/66fff0a73d64471b796a47984ab18cc844f3930b))

## [0.1.0-alpha.15](https://github.com/Cyenoch/takten/compare/@takten/cli@0.1.0-alpha.14...@takten/cli@0.1.0-alpha.15) (2026-12-31)


### Features

* **animation:** bake directional sprites and inspect their displayed motion ([635f628](https://github.com/Cyenoch/takten/commit/635f628f67f841fd5d9565e0a144b62bb17f9a08))
* **animation:** bake directional sprites and inspect their displayed motion ([1f203d5](https://github.com/Cyenoch/takten/commit/1f203d5d8dc93ff63bfffcc5ec6694c80cc205a9))
* reconcile local prediction, version scene saves and audit shipped game packages ([aec5969](https://github.com/Cyenoch/takten/commit/aec5969fd7956ac2419986f703b05b9f5777a43b))
* **render:** integrate spatial lighting, streaming and per-view rendering ([f81418a](https://github.com/Cyenoch/takten/commit/f81418acfeda2cd07a1265d0201ba01d6a5b738e))
* **render:** integrate spatial lighting, streaming and per-view rendering ([c0c1183](https://github.com/Cyenoch/takten/commit/c0c1183c01e575e61ca2029ce6acb7fe41351a2c))

## [0.1.0-alpha.14](https://github.com/Cyenoch/takten/compare/@takten/cli@0.1.0-alpha.13...@takten/cli@0.1.0-alpha.14) (2026-12-30)


### Features

* Verify platform routes with `takten playtest` and MCP. Build separate mini-game captures with `--device-frames`. ([8e5ccce](https://github.com/Cyenoch/takten/commit/8e5ccce128fe987b77ddb9f5f25e1863b00064eb))


### Testing

* Isolate browser playtests in separate projects. ([0ae5858](https://github.com/Cyenoch/takten/commit/0ae5858948331bf10a28ac8af17950acabfbef90))

## [0.1.0-alpha.13](https://github.com/Cyenoch/takten/compare/@takten/cli@0.1.0-alpha.12...@takten/cli@0.1.0-alpha.13) (2026-12-29)


### Features

* ship spatial lighting, layered navigation, story and cinematic tools ([ed078b1](https://github.com/Cyenoch/takten/commit/ed078b1253bdcd37d7f768afe75d6b265c65fabd))


### Bug Fixes

* align shadow coverage, preview revisions and movie playback ([2249ed6](https://github.com/Cyenoch/takten/commit/2249ed69ffc5edf610c58ed00b02f372dcbd72ae))
* keep browser capture state out of shared game runtimes ([412ad2d](https://github.com/Cyenoch/takten/commit/412ad2d019d221fccb058da80258b07b951a0496))

## [0.1.0-alpha.12](https://github.com/Cyenoch/takten/compare/@takten/cli@0.1.0-alpha.11...@takten/cli@0.1.0-alpha.12) (2026-12-28)


### Features

* **build,cli,server:** implement launch-local-room-peers ([cc72e59](https://github.com/Cyenoch/takten/commit/cc72e5971ec988cdcdbd9352647bb7cd3658b553))
* **build,cli,server:** implement package-bundled-room-containers ([87d7804](https://github.com/Cyenoch/takten/commit/87d7804b9da78e5db16d0cd0fed21744b5e54cbd))
* **build,cli:** implement audit-target-specific-game-budgets ([4bb1e25](https://github.com/Cyenoch/takten/commit/4bb1e25738f6f7fa8aa10f184a051e8c8cbc4b3d))
* **build,release:** split mini-game runtime into default startup subpackage ([62cd7d8](https://github.com/Cyenoch/takten/commit/62cd7d8e3572057c784e61c10ed27ede891b7488))
* **frostline:** wire multi-layer spatial acoustics and 12-view camera blends, purge legacy 320m Relay ([c233d60](https://github.com/Cyenoch/takten/commit/c233d603b39a452e374e5a632c9074fd9b4a0c5a))
* **input,camera,render,replay,net:** implement record-spatial-pointer-and-camera-samples ([d93578b](https://github.com/Cyenoch/takten/commit/d93578b235503e42455bfd4744b4f9cb52b11125))
* **net,server,build,cli:** implement declare-predicted-worlds and replicate-authoritative-player-inputs ([ecc94ad](https://github.com/Cyenoch/takten/commit/ecc94ad8381a60edb1990ee04fc32902ba4b1e0e))
* **scene,build,editor:** implement compile-scene-presentation-bindings ([a48e8fe](https://github.com/Cyenoch/takten/commit/a48e8fe747734768e5e1f89e839406d6b9a1c21b))
* **server,api-client,build,cli,frostline:** implement configure-room-regions-and-tickets and serve-bundled-room-games ([5d4c4e5](https://github.com/Cyenoch/takten/commit/5d4c4e5f2d67c29bfe112d09330ac4a4b6725b1b))
* **server,net,physics3d:** implement commit-authenticated-room-seats and seat-scoped motor claims (2.1, 2.2) ([302c8a4](https://github.com/Cyenoch/takten/commit/302c8a4d46268827f7817a1734d07c3b170fbb6e))
* ship spatial rendering, deterministic movement and large-world builds ([6b4b94d](https://github.com/Cyenoch/takten/commit/6b4b94ddbad0bc9c0ddb25953765f6aeac2220e4))


### Bug Fixes

* **graphics3d,release,cli,editor:** localize new 3D authoring labels and align release/room-container/editor tests ([9df604b](https://github.com/Cyenoch/takten/commit/9df604bcfab8b5d9e069bb78561d1e7d96c6ead6))
* stabilize editor and paired sessions and reduce visibility overhead ([d3223af](https://github.com/Cyenoch/takten/commit/d3223af76d8e9a104feac9653b3b503c45af783a))

## [0.1.0-alpha.11](https://github.com/Cyenoch/takten/compare/@takten/cli@0.1.0-alpha.10...@takten/cli@0.1.0-alpha.11) (2026-12-24)


### Features

* add layered particle and spatial visual effects to the engine and editor ([bc9c165](https://github.com/Cyenoch/takten/commit/bc9c16532a35486df7f7047cb5dba1ed710f1fd4))
* integrate spatial gameplay, collision baking and 2D platform motion ([9d2a4aa](https://github.com/Cyenoch/takten/commit/9d2a4aa3c38ac3931d8c330427c13cbf5307918b))
* **vfx:** ship programmable particle systems and Glass Guardian ([791427e](https://github.com/Cyenoch/takten/commit/791427e14de9e8a408cb051f081b73770ef45b5d))

## [0.1.0-alpha.10](https://github.com/Cyenoch/takten/compare/@takten/cli@0.1.0-alpha.9...@takten/cli@0.1.0-alpha.10) (2026-12-23)


### Features

* add voxel modeling and 3D animation authoring ([e0bce65](https://github.com/Cyenoch/takten/commit/e0bce65ac58c6886d8fd72a960f43fd36f6fb42b))
* launch the native Takten editor from npm with verified desktop bundles ([d16f174](https://github.com/Cyenoch/takten/commit/d16f17491576ae01b94da320b8af1fbc49fae566))
* **physics:** add deterministic 3D simulation and Rapier subpackages ([6496a15](https://github.com/Cyenoch/takten/commit/6496a15c43010a0b8b514ad4029d2105ffa28b64))


### Bug Fixes

* **physics:** enforce live constraints and consistent collision geometry ([8735f99](https://github.com/Cyenoch/takten/commit/8735f99f160d49fc45930dc117e74a784b809dcc))

## [0.1.0-alpha.9](https://github.com/Cyenoch/takten/compare/@takten/cli@0.1.0-alpha.8...@takten/cli@0.1.0-alpha.9) (2026-12-22)


### ⚠ BREAKING CHANGES

* **render:** Narrow View by kind before using planar helpers. Custom RenderApi implementations must declare their spatial capability.

### Features

* **render:** add opt-in 3D rendering with Three.js and PixiJS ([e2816f2](https://github.com/Cyenoch/takten/commit/e2816f2e2220e25db262455369b33ed6c3945bd8))


### Bug Fixes

* preserve 3D scene startup and package metadata across release builds ([16516d7](https://github.com/Cyenoch/takten/commit/16516d774019cd671d9a39573b192a478611e8d3))

## [0.1.0-alpha.8](https://github.com/Cyenoch/takten/compare/@takten/cli@0.1.0-alpha.7...@takten/cli@0.1.0-alpha.8) (2026-12-22)


### Bug Fixes

* **admin:** preserve the request origin for WebKit writes ([40043b8](https://github.com/Cyenoch/takten/commit/40043b8f57e95891242f39eb68a754f30ae4231d))
* **cli:** pin admin packages from the CLI dependency tree ([a671203](https://github.com/Cyenoch/takten/commit/a6712034d63c4c80cb46c98f53f74eb9f97185e6))

## [0.1.0-alpha.7](https://github.com/Cyenoch/takten/compare/@takten/cli@0.1.0-alpha.6...@takten/cli@0.1.0-alpha.7) (2026-12-22)


### Features

* ship a project-owned game admin console and standalone web client ([d695afb](https://github.com/Cyenoch/takten/commit/d695afb5cfe98eb4edeab752f75369b6def81a36))


### Bug Fixes

* pin inherited compiler settings to the selected editor snapshot ([d067603](https://github.com/Cyenoch/takten/commit/d0676033b3b3d63bb2de40816233ddd2a12e15a0))
* preserve ledger history and enforce admin contract boundaries ([464ceed](https://github.com/Cyenoch/takten/commit/464ceedf2482905fdd55c462b803557804e7329e))
* track inherited console build inputs and validate wallet currency before issuing credits ([1b1f6b7](https://github.com/Cyenoch/takten/commit/1b1f6b708f2a32abe46216de126b77419879a51d))

## [0.1.0-alpha.6](https://github.com/Cyenoch/takten/compare/@takten/cli@0.1.0-alpha.5...@takten/cli@0.1.0-alpha.6) (2026-12-22)


### Features

* unify ECS authoring, project snapshots and replay across the editor and agent tools ([f87c8e6](https://github.com/Cyenoch/takten/commit/f87c8e6e36d6ffc6f585bf03584eb76b42b610f3))

## [0.1.0-alpha.5](https://github.com/Cyenoch/takten/compare/@takten/cli@0.1.0-alpha.4...@takten/cli@0.1.0-alpha.5) (2026-12-21)


### Bug Fixes

* **tools:** harden build/cli/release containment, cloudflare/native packaging, babel rpc gate, and workspace lint/import gates ([6f4ab11](https://github.com/Cyenoch/takten/commit/6f4ab118fe3d437668249f9eded7ef20ce267a34))

## [0.1.0-alpha.4](https://github.com/Cyenoch/takten/compare/@takten/cli@0.1.0-alpha.3...@takten/cli@0.1.0-alpha.4) (2026-12-21)


### Features

* **build:** modernize default start screen, declarative customization, and built-in Takten icons ([6239eae](https://github.com/Cyenoch/takten/commit/6239eae95c7e23e4aaef69a031f32e38a7526e23))

## [0.1.0-alpha.3](https://github.com/Cyenoch/takten/compare/@takten/cli@0.1.0-alpha.2...@takten/cli@0.1.0-alpha.3) (2026-12-21)


### Features

* add Bun 1.5 AOT server builds and WebSocket backpressure ([b37b0ca](https://github.com/Cyenoch/takten/commit/b37b0cae5c8d9b22a4c0a251710da7b10a122417))
* **cloudflare:** add Cloudflare Workers target, precompiled WASM, and portable server runtime ([ca7376c](https://github.com/Cyenoch/takten/commit/ca7376c8bc82e64c130f83da6aebc9e5ee4b23da))
* **native:** add pure-Rust sdl3+wgpu native host, render/audio backends, and native desktop target ([898d188](https://github.com/Cyenoch/takten/commit/898d1880a85b15a569f13cbb00c788222f993177))


### Bug Fixes

* **deps:** upgrade Bun to 1.5.0 and migrate toolchain ([684e4e6](https://github.com/Cyenoch/takten/commit/684e4e6cf4c8227888e13a83f86ecd2df9888973))

## [0.1.0-alpha.2](https://github.com/Cyenoch/takten/compare/@takten/cli@0.1.0-alpha.1...@takten/cli@0.1.0-alpha.2) (2026-12-18)


### Bug Fixes

* **ci:** resolve 5 CI failures across lsp, editor, cli serve, and release tests ([d55c019](https://github.com/Cyenoch/takten/commit/d55c019296bf52173f951f654711917b58316f9e))
* **deps:** upgrade typescript to 7.1.2 ([f0aa1e6](https://github.com/Cyenoch/takten/commit/f0aa1e60cd252e780b72bbd5486347722a7bf0ae))
* **lsp:** catch async stdin write/flush rejections and balance checkProject shards ([18c3a29](https://github.com/Cyenoch/takten/commit/18c3a29da0d386d4e22db6eebe16ae70589bdf08))
