# Changelog

## [0.1.0-alpha.8](https://github.com/Cyenoch/takten/compare/@takten/save@0.1.0-alpha.7...@takten/save@0.1.0-alpha.8) (2026-12-31)


### Features

* reconcile local prediction, version scene saves and audit shipped game packages ([aec5969](https://github.com/Cyenoch/takten/commit/aec5969fd7956ac2419986f703b05b9f5777a43b))

## [0.1.0-alpha.7](https://github.com/Cyenoch/takten/compare/@takten/save@0.1.0-alpha.6...@takten/save@0.1.0-alpha.7) (2026-12-30)


### Bug Fixes

* Use the storage adapter for save locking so mini games can start in developer tools that expose Web Locks. ([8e5ccce](https://github.com/Cyenoch/takten/commit/8e5ccce128fe987b77ddb9f5f25e1863b00064eb))

## [0.1.0-alpha.6](https://github.com/Cyenoch/takten/compare/@takten/save@0.1.0-alpha.5...@takten/save@0.1.0-alpha.6) (2026-12-29)


### Features

* ship spatial lighting, layered navigation, story and cinematic tools ([ed078b1](https://github.com/Cyenoch/takten/commit/ed078b1253bdcd37d7f768afe75d6b265c65fabd))


### Bug Fixes

* keep restored poses, navigation and recovered saves consistent ([a750e59](https://github.com/Cyenoch/takten/commit/a750e599f0099251a81715511fa5b755766e4033))
* keep scrubbed cues on time and verify save prefixes before cleanup ([b96eff7](https://github.com/Cyenoch/takten/commit/b96eff74973d2895309eb596bb4eacd94a3293fa))
* preserve shared save chunks when a replacement is interrupted ([7edec44](https://github.com/Cyenoch/takten/commit/7edec44b323ac011a5b2eb5d2d0272d1426190a6))
* preserve short saves across codec changes and center terrain edge interpolation ([6e450a0](https://github.com/Cyenoch/takten/commit/6e450a0f2ccb31aa5071ad930125ff6cfb39c5da))
* rebuild restored animation layers and protect committed save chunks ([c09f0ca](https://github.com/Cyenoch/takten/commit/c09f0ca228b49b7aa02e23b72279c42f8f67150d))
* recover staged saves and resolve terrain contacts at exact boundaries ([8b38940](https://github.com/Cyenoch/takten/commit/8b38940730c5bfc6a5ff9d3c4b762eddc5caf8a8))

## [0.1.0-alpha.5](https://github.com/Cyenoch/takten/compare/@takten/save@0.1.0-alpha.4...@takten/save@0.1.0-alpha.5) (2026-12-28)


### Features

* **ecs,transform,physics3d,net:** implement reduce-spatial-rollback-working-set ([f7b4963](https://github.com/Cyenoch/takten/commit/f7b4963a4959412da25e06da6555576f40c28f2b))

## [0.1.0-alpha.4](https://github.com/Cyenoch/takten/compare/@takten/save@0.1.0-alpha.3...@takten/save@0.1.0-alpha.4) (2026-12-24)


### Features

* integrate spatial gameplay, collision baking and 2D platform motion ([9d2a4aa](https://github.com/Cyenoch/takten/commit/9d2a4aa3c38ac3931d8c330427c13cbf5307918b))

## [0.1.0-alpha.3](https://github.com/Cyenoch/takten/compare/@takten/save@0.1.0-alpha.2...@takten/save@0.1.0-alpha.3) (2026-12-23)


### Features

* **physics:** add deterministic 3D simulation and Rapier subpackages ([6496a15](https://github.com/Cyenoch/takten/commit/6496a15c43010a0b8b514ad4029d2105ffa28b64))

## [0.1.0-alpha.2](https://github.com/Cyenoch/takten/compare/@takten/save@0.1.0-alpha.1...@takten/save@0.1.0-alpha.2) (2026-12-21)


### Bug Fixes

* **features,physics2d:** resolve audit findings across gameplay features and physics backends ([1d7a514](https://github.com/Cyenoch/takten/commit/1d7a514ad395214db9350a64f21af182541a4645))
