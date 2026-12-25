# Design: Clustered Forward+ Local Lights, LTC Area Lights, and Baked GI Volumes

## Context

In `packages/backends/render-pixi/src/three/scene.ts:1614-1637`, Takten currently sorts all visible `PointLight` and `SpotLight` entities and hides everything beyond `limit = quality === "low" ? 4 : quality === "medium" ? 8 : 16`, passing all remaining lights globally into every Three.js fragment shader. Meanwhile, `Light3D` lacks rectangular area lights (`RectAreaLight`) and dynamic entities have no localized bounce irradiance outside global hemisphere/environment lighting.

## Goals / Non-Goals

- **Goals**:
  - Scale per-view local lights to 64 (`medium`) / 256 (`high`) with O(lights-in-cluster) per-fragment cost via Clustered Forward+.
  - Add `Light3D.kind: "rectArea"` backed by Three.js `0.188.0` LTC area lights across WebGL2 and WebGPU.
  - Add `LightProbeVolume3D` (3D grid of compact L2 SH coefficients) with normal-biased trilinear sampling for dynamic bounce GI.
- **Non-Goals**:
  - Real-time dynamic GI voxel cone tracing or ray tracing.
  - Deferred G-buffer pipeline replacement.

## Architecture & Decisions

### 1. Clustered Forward+ Local Light Culling

- **Grid layout**:
  - Default `16 x 9 x 24` frustum clusters (`3,456` clusters total — compact enough to run fast on both WebGPU compute and WebGL2 CPU/tiled upload!).
  - Logarithmic depth partitioning between `near` and `far`:
    `slice = clamp(floor(log(linearZ / near) * (Z_SLICES / log(far / near))), 0, Z_SLICES - 1)`.
  - View-space light spheres/cones (tight bounding sphere for `SpotLight` computed from cone apex, axis, range, and outer half-angle) are tested against each cluster's view-space AABB.
- **WebGPU path (`deviceGPU.ts`)**:
  - Compute shader (`@workgroup_size(4, 4, 4)` or `8x4x4`) builds cluster AABBs on projection change and assigns up to `maxLightsPerCluster` (e.g. `32`) intersecting light indices into `globalLightIndices` (`storage<u32>`) using an atomic counter, writing `(offset, count)` to `lightGrid` (`storage<uvec2>`), plus a compact `lights` storage buffer (48–64 bytes/light: position, range, color*intensity, direction, cosOuter/cosInner, shadowSlot).
  - Fragment shading integrates via TSL `lightsNode` custom clustered punctual light node so shadows on the top shadow-casting spot/point lights (from `add-cascaded-and-local-spatial-shadows`) compose seamlessly with non-shadowed clustered lights.
- **WebGL2 path (`deviceGL.ts`)**:
  - Because WebGL2 lacks compute shaders, compute the cluster assignment on CPU over the compact `16 x 9 x 24` grid using each light's projected screen tile rectangle `[minX..maxX, minY..maxY]` and `[minZ..maxZ]` slice range (touching only the light's bounding clusters — typically 5–40 cells per light, taking <0.15 ms for 128 lights in a zero-allocation `Uint16Array` scratch buffer!).
  - Upload two tiny data textures per frame (only when lights or camera move):
    - `tkLightData` (`RGBA32F`, `4 x maxLights`, e.g. `4 x 256` = 16 KB) holding packed light parameters.
    - `tkClusterGrid` (`RG32UI` / `RGBA16UI`, `16 * 9 x 24`) holding `(offset, count)` per cluster, and `tkLightIndices` (`R16UI`, up to `16384` entries = 32 KB).
  - Isolated per-material `onBeforeCompile` (keyed by `+ "/clustered"`) adds the clustered light loop in `precision highp float;` using Three.js's exact `RE_Direct_Physical` BRDF chunk so clustered lights match standard PBR specular/diffuse response identically!
- **Fallback**: On `low` tier (or if `maxLights <= 8` in a view — fast-path optimization!), bypass cluster packing and use standard Three.js uniform lights with zero overhead.

### 2. Rectangular Area Lights (`RectAreaLight` via LTC)

- Extend `Light3D` in `packages/features/graphics3d/src/components.ts`:
  - `kind: enumField(["ambient", "directional", "point", "spot", "hemisphere", "rectArea"])`
  - `width: f32(1)`, `height: f32(1)` (validated `> 0` and finite when `kind === "rectArea"`).
- Initialize Three.js `0.188.0`'s bundled LTC lookup tables once per renderer:
  - WebGL2: `RectAreaLightUniformsLib.init()` (`three/addons/lights/RectAreaLightUniformsLib.js`).
  - WebGPU: `RectAreaLightNode.setLTC(RectAreaLightTexturesLib.init())` (`three/addons/lights/RectAreaLightTexturesLib.js`).
- Enforce tier budgets (`low: 0` or clamped, `medium: 4`, `high: 8` active in-frustum `RectAreaLight`s prioritized by `(priority desc, intensity * area / distSq desc, entityId asc)`).

### 3. 3D Light Probe Irradiance Volumes (`LightProbeVolume3D`)

- Define `LightProbeVolume3D` in `packages/features/graphics3d/src/components.ts`:
  - `source: u32(0)` (binary L2 SH volume asset handle loaded via `@takten/assets` containing `gridX, gridY, gridZ` dimensions and `gridX * gridY * gridZ * 27` `Float16`/`Float32` L2 SH coefficients).
  - `sizeX/Y/Z` (world extents centered at `Transform3D`), `intensity: f32(1)`, `normalBias: f32(0.15)`, `priority: i32(0)`, `layer: u8(0)`.
- **GPU Packing**: Pack the 9 RGB L2 SH coefficients (27 floats -> 7 `vec4` values per probe, using `RGBA16F` 3D texture of size `(gridX * 7, gridY, gridZ)` or 7 compact `RGBA16F` 3D textures / tiled 2D atlas so hardware trilinear interpolation works across `(x, y, z)` in 7 texture fetches with zero manual 8-corner math when unmasked, OR manual 8-corner weighted trilinear with geometric-normal visibility weight `max(0.05, dot(dirToProbe, N) * 0.5 + 0.5)^2` to prevent thin-wall light leaking!).
  - Choose **normal-biased + visibility-weighted 8-corner sampling** from a single packed `RGBA16F` 2D/3D data texture: shift sample position by `N * normalBias`, weight each of the 8 surrounding lattice probes by `trilinearWeight * smoothstep(-0.2, 0.4, dot(normalize(probePos - P), N))` (normalized by total weight, falling back cleanly to pure trilinear if sum approaches 0), then evaluate L2 SH in `highp` and clamp `max(irradiance, vec3(0.0))` to suppress ringing.
- **Static + Dynamic coexistence**: Surfaces with a UV1 `lightMap` use their baked lightmap directly and skip `LightProbeVolume3D` diffuse override (avoiding double-counting bounce light), while dynamic/un-lightmapped meshes evaluate the highest-priority enclosing `LightProbeVolume3D` blended smoothly at volume borders into the global environment/hemisphere diffuse term.

## Risks / Trade-offs

- **WebGL2 integer texture compatibility**: Core WebGL2 guarantees `RG16UI` / `R16UI` textures and `usampler2D` `texelFetch`. Avoid `RGBA32F` linear filtering assumptions (always use `NearestFilter` + `texelFetch` for `tkLightData`, `tkClusterGrid`, and `tkLightIndices`).
- **Offline SH baking workflow**: Provide a deterministic headless bake helper in `@takten/media` (sampling scene probes or analytical hemisphere/direct lighting into the binary `.shvol` format) so games can author and test `LightProbeVolume3D` deterministically without external engine tools.
