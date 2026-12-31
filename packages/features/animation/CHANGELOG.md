# Changelog

## [0.1.0-alpha.11](https://github.com/Cyenoch/takten/compare/@takten/animation@0.1.0-alpha.10...@takten/animation@0.1.0-alpha.11) (2026-12-31)


### Features

* **animation:** bake directional sprites and inspect their displayed motion ([635f628](https://github.com/Cyenoch/takten/commit/635f628f67f841fd5d9565e0a144b62bb17f9a08))
* **animation:** bake directional sprites and inspect their displayed motion ([1f203d5](https://github.com/Cyenoch/takten/commit/1f203d5d8dc93ff63bfffcc5ec6694c80cc205a9))
* **render:** integrate spatial lighting, streaming and per-view rendering ([f81418a](https://github.com/Cyenoch/takten/commit/f81418acfeda2cd07a1265d0201ba01d6a5b738e))
* **render:** integrate spatial lighting, streaming and per-view rendering ([c0c1183](https://github.com/Cyenoch/takten/commit/c0c1183c01e575e61ca2029ce6acb7fe41351a2c))

## [0.1.0-alpha.10](https://github.com/Cyenoch/takten/compare/@takten/animation@0.1.0-alpha.9...@takten/animation@0.1.0-alpha.10) (2026-12-30)


### Features

* preserve 2D artwork and bindings across import and recovery ([7d7d188](https://github.com/Cyenoch/takten/commit/7d7d1883894e0eb2e97833bf8945e0177cce8259))

## [0.1.0-alpha.9](https://github.com/Cyenoch/takten/compare/@takten/animation@0.1.0-alpha.8...@takten/animation@0.1.0-alpha.9) (2026-12-30)


### Features

* Bind skin meshes, paint bone weights and attach equipment to sprites and bones. Import DragonBones events and IK curves. ([8e5ccce](https://github.com/Cyenoch/takten/commit/8e5ccce128fe987b77ddb9f5f25e1863b00064eb))

## [0.1.0-alpha.8](https://github.com/Cyenoch/takten/compare/@takten/animation@0.1.0-alpha.7...@takten/animation@0.1.0-alpha.8) (2026-12-29)


### Features

* ship spatial lighting, layered navigation, story and cinematic tools ([ed078b1](https://github.com/Cyenoch/takten/commit/ed078b1253bdcd37d7f768afe75d6b265c65fabd))


### Bug Fixes

* align fixed-step cues and model poses across playback and restore ([6915356](https://github.com/Cyenoch/takten/commit/69153563fef00a92ecf3b6673b0dea68c7fe76e8))
* align resumed frame batches with the visible timeline clock ([673169f](https://github.com/Cyenoch/takten/commit/673169f1c9dfd1cf3734f7ccec5b81150d549bd4))
* align sequence previews, nested loop events and spatial boundaries ([7be408a](https://github.com/Cyenoch/takten/commit/7be408a90320122f3103fc344f22bc3b286212c9))
* dispatch nested timeline events at exact authored boundaries ([87cb2c5](https://github.com/Cyenoch/takten/commit/87cb2c54561e689751f4e684872fad0142ed1429))
* keep restored poses, navigation and recovered saves consistent ([a750e59](https://github.com/Cyenoch/takten/commit/a750e599f0099251a81715511fa5b755766e4033))
* keep scrubbed cues on time and verify save prefixes before cleanup ([b96eff7](https://github.com/Cyenoch/takten/commit/b96eff74973d2895309eb596bb4eacd94a3293fa))
* prepare committed model drivers before sampling step input ([1826107](https://github.com/Cyenoch/takten/commit/18261073783be7992d4bf0b27430c18d68c5dafd))
* rebuild restored animation layers and protect committed save chunks ([c09f0ca](https://github.com/Cyenoch/takten/commit/c09f0ca228b49b7aa02e23b72279c42f8f67150d))
* resolve finite terrain edges and keep playback on the same loop clock ([69cbb89](https://github.com/Cyenoch/takten/commit/69cbb89ce3f303a44723e0fa20f3e67e1f99e8b4))
* resolve frame offsets after joining timeline batches ([7e203d7](https://github.com/Cyenoch/takten/commit/7e203d716190e40aaeb0397de31f1e748e26a0a3))
* retain explicit cue offsets and own hot-reload input buffers ([9cdb118](https://github.com/Cyenoch/takten/commit/9cdb118069da4e12438163a47cf991a7a0ddede3))
* retain the fractional playhead between timeline samples ([e99d3e1](https://github.com/Cyenoch/takten/commit/e99d3e17a20b5ec07eaeb47ab6ed584a3c525ca6))
* sample repeated frame intervals and terrain edges consistently ([7ba4c07](https://github.com/Cyenoch/takten/commit/7ba4c0721567902db63b4e5c575e2fcaf0639b31))
* sample timeline tracks and animation contacts from committed clocks ([a23e60b](https://github.com/Cyenoch/takten/commit/a23e60b1574ed3a5c8e5b59bc46def431fc9d180))

## [0.1.0-alpha.7](https://github.com/Cyenoch/takten/compare/@takten/animation@0.1.0-alpha.6...@takten/animation@0.1.0-alpha.7) (2026-12-28)


### Features

* **animation,graphics3d,render-pixi,editor:** implement layer-spatial-animation-machines ([997b9c6](https://github.com/Cyenoch/takten/commit/997b9c66cb95b97f58eb0c8eaedcfda208b7210f))
* **debug,render:** implement measure-spatial-frame-costs ([0b856ad](https://github.com/Cyenoch/takten/commit/0b856ad4602769b7151843104be48447a7852156))
* **graphics3d,render,render-pixi,build,frostline:** implement add-lit-surfaces-and-cutaways ([#06](https://github.com/Cyenoch/takten/issues/06)) ([9d8fc0f](https://github.com/Cyenoch/takten/commit/9d8fc0f6e5d323e8f2dfe57a7e1ec80ec7523782))
* ship spatial rendering, deterministic movement and large-world builds ([6b4b94d](https://github.com/Cyenoch/takten/commit/6b4b94ddbad0bc9c0ddb25953765f6aeac2220e4))

## [0.1.0-alpha.6](https://github.com/Cyenoch/takten/compare/@takten/animation@0.1.0-alpha.5...@takten/animation@0.1.0-alpha.6) (2026-12-24)


### Features

* add layered particle and spatial visual effects to the engine and editor ([bc9c165](https://github.com/Cyenoch/takten/commit/bc9c16532a35486df7f7047cb5dba1ed710f1fd4))
* integrate spatial gameplay, collision baking and 2D platform motion ([9d2a4aa](https://github.com/Cyenoch/takten/commit/9d2a4aa3c38ac3931d8c330427c13cbf5307918b))
* **vfx:** ship programmable particle systems and Glass Guardian ([791427e](https://github.com/Cyenoch/takten/commit/791427e14de9e8a408cb051f081b73770ef45b5d))

## [0.1.0-alpha.5](https://github.com/Cyenoch/takten/compare/@takten/animation@0.1.0-alpha.4...@takten/animation@0.1.0-alpha.5) (2026-12-23)


### Features

* add voxel modeling and 3D animation authoring ([e0bce65](https://github.com/Cyenoch/takten/commit/e0bce65ac58c6886d8fd72a960f43fd36f6fb42b))
* **physics:** add deterministic 3D simulation and Rapier subpackages ([6496a15](https://github.com/Cyenoch/takten/commit/6496a15c43010a0b8b514ad4029d2105ffa28b64))

## [0.1.0-alpha.4](https://github.com/Cyenoch/takten/compare/@takten/animation@0.1.0-alpha.3...@takten/animation@0.1.0-alpha.4) (2026-12-22)


### Features

* unify ECS authoring, project snapshots and replay across the editor and agent tools ([f87c8e6](https://github.com/Cyenoch/takten/commit/f87c8e6e36d6ffc6f585bf03584eb76b42b610f3))

## [0.1.0-alpha.3](https://github.com/Cyenoch/takten/compare/@takten/animation@0.1.0-alpha.2...@takten/animation@0.1.0-alpha.3) (2026-12-21)


### Bug Fixes

* **features,physics2d:** resolve audit findings across gameplay features and physics backends ([1d7a514](https://github.com/Cyenoch/takten/commit/1d7a514ad395214db9350a64f21af182541a4645))

## [0.1.0-alpha.2](https://github.com/Cyenoch/takten/compare/@takten/animation@0.1.0-alpha.1...@takten/animation@0.1.0-alpha.2) (2026-12-21)


### Performance Improvements

* **aot:** optimize ECS, feature systems, and Box2D hot paths for Bun AOT ([943788e](https://github.com/Cyenoch/takten/commit/943788e297773547fad275c944e217fd010f01ac))
