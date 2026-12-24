# Changelog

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
