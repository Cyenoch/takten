# Changelog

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
