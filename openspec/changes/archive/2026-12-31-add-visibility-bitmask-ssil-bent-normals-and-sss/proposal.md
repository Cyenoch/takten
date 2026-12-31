# Why

Basic single-bounce Ground Truth Ambient Occlusion (`upgrade-spatial-lighting-ao-tonemapping-and-volumetrics`) darkens crevices effectively, but leaves three major realism gaps in Takten's indirect illumination and organic material shading:

1. **Over-darkened single-bounce AO and sky-reflection leaking in crevices**: Single-bounce scalar AO turns bright snow, white architectural corners, and skin creases unnaturally gray while leaving IBL specular and diffuse lookups oriented along the unbent geometric normal, letting outdoor sky light bleed into occluded cavities.
2. **No real-time colored diffuse bounce light (SSIL / SSGI) and thin-object over-occlusion**: Brightly lit green grass, red neon signs, or warm floors cast zero colored bounce onto neighboring geometry, and standard two-angle horizon AO assumes infinitely thick occluders — falsely blocking all light behind thin railings, pillars, and branches.
3. **Plastic-looking organic surfaces and backlit foliage**: Characters' skin, wax, marble, and jade lack subsurface light diffusion, while thin leaves, banners, and fabric lack physically grounded dual-sided backlit translucency.

# What Changes

- **GTAO Multi-Bounce Approximation & Bent Normals**: Upgrade the GTAO pass to compute albedo-modulated multi-bounce energy recovery and output a screen-space **Bent Normal** (dominant unoccluded hemisphere direction) that bends diffuse and specular IBL lookups away from occluders and tightens specular cone occlusion.
- **Visibility-Bitmask Screen-Space Indirect Lighting (SSIL / SSGI)**: Add an opt-in `high`-tier Screen-Space Indirect Lighting pass using 32-bit hemisphere-slice visibility bitmasks (supporting finite-thickness thin occluders so light passes cleanly behind railings and foliage) sampling the mipmapped opaque color pyramid to gather real-time single-frame colored diffuse bounce light, denoised by a depth-normal cross-bilateral filter.
- **Separable Screen-Space Subsurface Scattering (SSSSS) & Thin-Surface Translucency**: Extend `Surface3D` and glTF materials with optional subsurface profiles (`subsurfaceMode: "none" | "thin" | "separable"`, `subsurfaceColor`, `subsurfaceRadius`, `thicknessMap`):
  - `"thin"`: cheap single-pass dual-sided backlit transmission for foliage, cloth, and paper across all quality tiers.
  - `"separable"`: two-pass (horizontal + vertical) depth- and normal-aware screen-space diffuse scattering kernel on `high` tier that softens skin, jade, and wax diffuse lighting without blurring specular highlights.

# Capabilities

### Modified Capabilities

- `system-3d-rendering` — Expose opt-in multi-bounce GTAO with bent normals, `high`-tier visibility-bitmask SSIL/SSGI, and `Surface3D` thin/separable subsurface scattering profiles across quality tiers.
- `system-rendering-shaders` — Specify `highp` albedo multi-bounce GTAO, bent-normal IBL cone occlusion, 32-bit visibility-bitmask SSIL slice integration, and diffuse-isolated separable SSS kernels across WebGL2 and WebGPU.

# Impact

- **Affected packages**: `packages/features/graphics3d`, `packages/core/render`, `packages/backends/render-pixi`.
- **Dependencies**: Zero new dependencies. Reuses the shared depth-normal-roughness prepass (`add-spatial-contact-shadows-hiz-ssr-smaa-and-camera-optics`) and opaque color mip pyramid (`add-transmission-pyramid-wboit-and-msaa-blend-preservation`).
- **Determinism**: Single-frame deterministic spatial filtering (no temporal ghosting or frame-history divergence); zero simulation impact.

# Non-Goals

- Hardware ray-traced global illumination or multi-frame temporal GI accumulation requiring motion vectors.
- Volumetric raymarched participating media inside solid skin meshes.
