# Changelog

## [0.1.0-alpha.8](https://github.com/Cyenoch/takten/compare/@takten/navigation@0.1.0-alpha.7...@takten/navigation@0.1.0-alpha.8) (2027-01-01)


### Features

* **navigation:** find the cheapest route to any available graph point ([eb6284d](https://github.com/Cyenoch/takten/commit/eb6284d7a91eaf8e17a3ce0ed51fd55e47fdb339))

## [0.1.0-alpha.7](https://github.com/Cyenoch/takten/compare/@takten/navigation@0.1.0-alpha.6...@takten/navigation@0.1.0-alpha.7) (2026-12-30)


### Bug Fixes

* Refresh terrain defaults when tile sets change while preserving explicit area costs and permissions through rollback. ([8e5ccce](https://github.com/Cyenoch/takten/commit/8e5ccce128fe987b77ddb9f5f25e1863b00064eb))

## [0.1.0-alpha.6](https://github.com/Cyenoch/takten/compare/@takten/navigation@0.1.0-alpha.5...@takten/navigation@0.1.0-alpha.6) (2026-12-29)


### Features

* ship spatial lighting, layered navigation, story and cinematic tools ([ed078b1](https://github.com/Cyenoch/takten/commit/ed078b1253bdcd37d7f768afe75d6b265c65fabd))


### Bug Fixes

* align sequence previews, nested loop events and spatial boundaries ([7be408a](https://github.com/Cyenoch/takten/commit/7be408a90320122f3103fc344f22bc3b286212c9))
* keep restored poses, navigation and recovered saves consistent ([a750e59](https://github.com/Cyenoch/takten/commit/a750e599f0099251a81715511fa5b755766e4033))
* stabilize spatial queries, waypoint arrival and camera rendering ([ec3e92d](https://github.com/Cyenoch/takten/commit/ec3e92d48d511dfb9e568e6d8d6a6e800549c4fb))

## [0.1.0-alpha.5](https://github.com/Cyenoch/takten/compare/@takten/navigation@0.1.0-alpha.4...@takten/navigation@0.1.0-alpha.5) (2026-12-28)


### Features

* **debug,render:** implement measure-spatial-frame-costs ([0b856ad](https://github.com/Cyenoch/takten/commit/0b856ad4602769b7151843104be48447a7852156))
* **navigation:** add opt-in restorable route continuation ([a6e777a](https://github.com/Cyenoch/takten/commit/a6e777ab740b3501b314b4d7c976c5e6715c7c9e))
* **server,build:** implement prepare-scoped-game-rooms ([594ef82](https://github.com/Cyenoch/takten/commit/594ef8227998835df3486d111cf71849b182c6a5))
* ship spatial rendering, deterministic movement and large-world builds ([6b4b94d](https://github.com/Cyenoch/takten/commit/6b4b94ddbad0bc9c0ddb25953765f6aeac2220e4))


### Bug Fixes

* preserve view, motion and session state across retries ([5f32339](https://github.com/Cyenoch/takten/commit/5f3233991d4d7a0252e410f2a1f0e3eabb472f03))

## [0.1.0-alpha.4](https://github.com/Cyenoch/takten/compare/@takten/navigation@0.1.0-alpha.3...@takten/navigation@0.1.0-alpha.4) (2026-12-24)


### Features

* integrate spatial gameplay, collision baking and 2D platform motion ([9d2a4aa](https://github.com/Cyenoch/takten/commit/9d2a4aa3c38ac3931d8c330427c13cbf5307918b))

## [0.1.0-alpha.3](https://github.com/Cyenoch/takten/compare/@takten/navigation@0.1.0-alpha.2...@takten/navigation@0.1.0-alpha.3) (2026-12-22)


### Features

* unify ECS authoring, project snapshots and replay across the editor and agent tools ([f87c8e6](https://github.com/Cyenoch/takten/commit/f87c8e6e36d6ffc6f585bf03584eb76b42b610f3))

## [0.1.0-alpha.2](https://github.com/Cyenoch/takten/compare/@takten/navigation@0.1.0-alpha.1...@takten/navigation@0.1.0-alpha.2) (2026-12-21)


### Performance Improvements

* **aot:** optimize ECS, feature systems, and Box2D hot paths for Bun AOT ([943788e](https://github.com/Cyenoch/takten/commit/943788e297773547fad275c944e217fd010f01ac))
