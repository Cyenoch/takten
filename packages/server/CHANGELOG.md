# Changelog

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
