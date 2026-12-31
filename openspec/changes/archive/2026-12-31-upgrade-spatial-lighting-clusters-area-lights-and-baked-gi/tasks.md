The archived `deliver-spatial-lighting` change owns cluster selection and baked irradiance on all three renderers. See [design.md](design.md) for the differences from the original draft and [verification.md](verification.md) for the evidence.

## 1. Clustered Forward+ local lights

- [x] 1.1 Verify the shared 16 × 9 × 24 conservative assignment, reusable mask storage, linear orthographic and logarithmic perspective depth, and bounded WebGL2, WebGPU and native uploads.
- [x] 1.2 Verify high-precision physical lighting on all three paths, including shadow composition, direct traversal through 16 lights, dense overlap and low quality.
- [x] 1.3 Test 64–256 local lights against direct traversal, standard and reversed depth, zero omissions within budget, finite clamped boundary indices and low-tier priority fallback.

## 2. Rectangular area lights

- [x] 2.1 Add `Light3D.kind: "rectArea"`, width and height, validation, per-view budgets, Three.js LTC tables and device diagnostics. Regenerate component docs with `bun run docs`.
- [x] 2.2 Test rectangular diffuse and glossy response, roughness, roll, clearcoat, normal incidence, invalid dimensions, mixed budgets and device replacement on WebGL2 and WebGPU.

## 3. Light probe irradiance volumes

- [x] 3.1 Verify the existing `LightProbeVolume3D`, versioned binary validation and source replacement in graphics3d, and deterministic offline baking in media.
- [x] 3.2 Verify float32 visibility storage, eight-corner visibility-weighted L2 evaluation and negative ringing suppression across WebGL2, WebGPU and native wgpu. Verify lightmap precedence on WebGL2 and WebGPU.
- [x] 3.3 Add integration tests verifying smooth dynamic-actor irradiance transitions across rooms, anti-leakage behavior near thin walls, and `bun run check` + `bun run test` passing.
