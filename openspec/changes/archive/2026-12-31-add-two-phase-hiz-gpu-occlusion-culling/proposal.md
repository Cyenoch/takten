# Why

Takten's `Interior3D` / `Opening3D` portal system (`packages/backends/render-pixi/src/three/visibility.ts`) only culls geometry placed inside explicitly authored axis-aligned interior boxes. Outdoor worlds with hills, canyons, large buildings, walls, and dense towns have zero general occlusion culling: every mesh hidden behind a mountain or opaque skyscraper still runs vertex shaders, draw submissions, and shadow-caster passes. Meanwhile, naive single-phase previous-frame Hi-Z culling introduces visible 1-frame object popping whenever the camera turns rapidly or cuts to a new vantage point.

# What Changes

- **Two-Phase Zero-Popping Hi-Z GPU Occlusion Culling (WebGPU primary path)**: Reuse the conservative Hierarchical-Z (Hi-Z) depth pyramid to run a two-phase GPU-driven culling loop for opaque chunks, `BatchedMesh` groups, and large `InstancedMesh` clusters:
  - **Phase 1**: Draw objects visible in the previous frame via indirect draw arguments (`drawIndexedIndirect`), then generate the current frame's conservative Hi-Z depth pyramid.
  - **Phase 2**: Test all previously hidden in-frustum AABBs against the fresh current-frame Hi-Z pyramid in a compute shader, compact newly visible objects into Phase 2 indirect draw buffers via atomic counters, and draw them in the same frame — guaranteeing **zero 1-frame popping** even across rapid camera cuts.
- **Zero-Stall Conservative WebGL2 Occlusion Path**: On WebGL2 (where compute indirect draws are unavailable), support conservative coarse occluder culling for large static chunks / buildings via low-resolution software masked Hi-Z rasterization of major tagged occluders (or non-blocking 1-frame-tolerant `ANY_SAMPLES_PASSED_CONSERVATIVE` queries with automatic full-pass bypass on camera cuts).
- **Tight Shadow-Caster Frustum & Receiver-Intersection Culling**: Intersect shadow-caster bounding spheres against the visible receiver volume extruded along the light direction so off-screen objects whose shadows cannot land inside the camera frustum are culled before shadow rasterization.

# Capabilities

### Modified Capabilities

- `system-3d-rendering` — Add opt-in two-phase Hi-Z occlusion culling (WebGPU GPU-driven indirect path and conservative WebGL2 fallback) plus shadow-caster receiver-hull culling with diagnostic visibility counters.
- `system-rendering-shaders` — Define conservative AABB screen-space projection, `2x2` Hi-Z mip selection, reversed-Z/standard-Z depth tests, and GPU indirect draw compaction kernels.

# Impact

- **Affected packages**: `packages/features/graphics3d`, `packages/core/render`, `packages/backends/render-pixi`.
- **Dependencies**: Zero new dependencies. Shares the Hi-Z depth pyramid with `add-spatial-contact-shadows-hiz-ssr-smaa-and-camera-optics` and integrates cleanly with `BatchedMesh` / `InstancedMesh` (`scale-spatial-batching-multipart-batchedmesh-and-skinned-crowds`).
- **Determinism**: Strictly presentation culling; never omits visible pixels and never alters simulation state.

# Non-Goals

- Visibility-buffer / triangle-level meshlet software rasterization.
- Replacing `Interior3D` / `Opening3D` portal culling (both compose cleanly: portal culling rejects closed rooms before GPU Hi-Z tests).
