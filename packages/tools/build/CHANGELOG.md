# Changelog

## [0.1.0-alpha.9](https://github.com/Cyenoch/takten/compare/@takten/build@0.1.0-alpha.8...@takten/build@0.1.0-alpha.9) (2026-12-24)


### Features

* add layered particle and spatial visual effects to the engine and editor ([bc9c165](https://github.com/Cyenoch/takten/commit/bc9c16532a35486df7f7047cb5dba1ed710f1fd4))
* integrate spatial gameplay, collision baking and 2D platform motion ([9d2a4aa](https://github.com/Cyenoch/takten/commit/9d2a4aa3c38ac3931d8c330427c13cbf5307918b))
* ship Frostline, Emberfall, the Takten website and voxel editing tools ([f534b1d](https://github.com/Cyenoch/takten/commit/f534b1de3834f69fda491df38de0ebf47bc3ab0c))
* **vfx:** ship programmable particle systems and Glass Guardian ([791427e](https://github.com/Cyenoch/takten/commit/791427e14de9e8a408cb051f081b73770ef45b5d))

## [0.1.0-alpha.8](https://github.com/Cyenoch/takten/compare/@takten/build@0.1.0-alpha.7...@takten/build@0.1.0-alpha.8) (2026-12-23)


### Features

* add voxel modeling and 3D animation authoring ([e0bce65](https://github.com/Cyenoch/takten/commit/e0bce65ac58c6886d8fd72a960f43fd36f6fb42b))
* **physics:** add deterministic 3D simulation and Rapier subpackages ([6496a15](https://github.com/Cyenoch/takten/commit/6496a15c43010a0b8b514ad4029d2105ffa28b64))


### Bug Fixes

* **physics:** enforce live constraints and consistent collision geometry ([8735f99](https://github.com/Cyenoch/takten/commit/8735f99f160d49fc45930dc117e74a784b809dcc))

## [0.1.0-alpha.7](https://github.com/Cyenoch/takten/compare/@takten/build@0.1.0-alpha.6...@takten/build@0.1.0-alpha.7) (2026-12-22)


### ⚠ BREAKING CHANGES

* **render:** Narrow View by kind before using planar helpers. Custom RenderApi implementations must declare their spatial capability.

### Features

* **render:** add opt-in 3D rendering with Three.js and PixiJS ([e2816f2](https://github.com/Cyenoch/takten/commit/e2816f2e2220e25db262455369b33ed6c3945bd8))


### Bug Fixes

* preserve 3D scene startup and package metadata across release builds ([16516d7](https://github.com/Cyenoch/takten/commit/16516d774019cd671d9a39573b192a478611e8d3))

## [0.1.0-alpha.6](https://github.com/Cyenoch/takten/compare/@takten/build@0.1.0-alpha.5...@takten/build@0.1.0-alpha.6) (2026-12-22)


### Features

* ship a project-owned game admin console and standalone web client ([d695afb](https://github.com/Cyenoch/takten/commit/d695afb5cfe98eb4edeab752f75369b6def81a36))


### Bug Fixes

* **build:** match editor configuration edits by on-disk spelling ([a6cc7a5](https://github.com/Cyenoch/takten/commit/a6cc7a5be07c68f1df688fe0e01de81870684112))
* pin inherited compiler settings to the selected editor snapshot ([d067603](https://github.com/Cyenoch/takten/commit/d0676033b3b3d63bb2de40816233ddd2a12e15a0))
* preserve ledger history and enforce admin contract boundaries ([464ceed](https://github.com/Cyenoch/takten/commit/464ceedf2482905fdd55c462b803557804e7329e))
* **server:** enforce atomic database and object storage operations ([a5f3091](https://github.com/Cyenoch/takten/commit/a5f309154d1c0a407049dcd38926b63df6155a8f))
* track inherited console build inputs and validate wallet currency before issuing credits ([1b1f6b7](https://github.com/Cyenoch/takten/commit/1b1f6b708f2a32abe46216de126b77419879a51d))

## [0.1.0-alpha.5](https://github.com/Cyenoch/takten/compare/@takten/build@0.1.0-alpha.4...@takten/build@0.1.0-alpha.5) (2026-12-22)


### Features

* unify ECS authoring, project snapshots and replay across the editor and agent tools ([f87c8e6](https://github.com/Cyenoch/takten/commit/f87c8e6e36d6ffc6f585bf03584eb76b42b610f3))

## [0.1.0-alpha.4](https://github.com/Cyenoch/takten/compare/@takten/build@0.1.0-alpha.3...@takten/build@0.1.0-alpha.4) (2026-12-21)


### Bug Fixes

* **release:** restore runtime @types/bun in @takten/build and emitted .d.ts @takten/signals in @takten/ui-kit ([257da2b](https://github.com/Cyenoch/takten/commit/257da2b206a482e734ead5d99af207011a5d3e79))
* **tools:** harden build/cli/release containment, cloudflare/native packaging, babel rpc gate, and workspace lint/import gates ([6f4ab11](https://github.com/Cyenoch/takten/commit/6f4ab118fe3d437668249f9eded7ef20ce267a34))

## [0.1.0-alpha.3](https://github.com/Cyenoch/takten/compare/@takten/build@0.1.0-alpha.2...@takten/build@0.1.0-alpha.3) (2026-12-21)


### Features

* **build:** modernize default start screen, declarative customization, and built-in Takten icons ([6239eae](https://github.com/Cyenoch/takten/commit/6239eae95c7e23e4aaef69a031f32e38a7526e23))


### Bug Fixes

* **ci:** exclude .native modules from portable tsconfig.game.json, drop Buffer in render-native, and install libxtst-dev for Linux SDL3 ([dc0ce3c](https://github.com/Cyenoch/takten/commit/dc0ce3c208159befbd3168c6a77594a10f2d7345))

## [0.1.0-alpha.2](https://github.com/Cyenoch/takten/compare/@takten/build@0.1.0-alpha.1...@takten/build@0.1.0-alpha.2) (2026-12-21)


### Features

* add Bun 1.5 AOT server builds and WebSocket backpressure ([b37b0ca](https://github.com/Cyenoch/takten/commit/b37b0cae5c8d9b22a4c0a251710da7b10a122417))
* **cloudflare:** add Cloudflare Workers target, precompiled WASM, and portable server runtime ([ca7376c](https://github.com/Cyenoch/takten/commit/ca7376c8bc82e64c130f83da6aebc9e5ee4b23da))
* **native:** add pure-Rust sdl3+wgpu native host, render/audio backends, and native desktop target ([898d188](https://github.com/Cyenoch/takten/commit/898d1880a85b15a569f13cbb00c788222f993177))


### Bug Fixes

* **cloudflare:** resolve DO platform/admission/hibernation, D1 transactions, portable server subpaths, and Wrangler migrations ([9cbaedd](https://github.com/Cyenoch/takten/commit/9cbaedde7c75974f0da7168a3cfa698e392e4123))
* **cloudflare:** route exact prefix paths in run_worker_first, scope fullstack browser checks to public/, and export tickets from @takten/server/cloudflare ([9d761e7](https://github.com/Cyenoch/takten/commit/9d761e7a44cf794dbbb19825756585ecad725d37))
* **deps:** upgrade Bun to 1.5.0 and migrate toolchain ([684e4e6](https://github.com/Cyenoch/takten/commit/684e4e6cf4c8227888e13a83f86ecd2df9888973))
* **hmr:** serialize UI swaps and verify full latency ([09869da](https://github.com/Cyenoch/takten/commit/09869da240e61b62c26e36470f9fdf01fbcad58c))
* **native:** resolve swapchain resize, macOS codesign, audio fade, playtest SHA-256, and render-native review findings ([6ba3471](https://github.com/Cyenoch/takten/commit/6ba3471e815755195e9e3ace367e61e2c3235fe6))
