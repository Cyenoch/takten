# Why

Four gaps currently leave stylized games, tactical selection interfaces, cutaway occlusion views, and dynamic weather environments broken or unsupported in Takten's 3D pipeline:

1. **Broken `Cutaway3D.mode: "stencil"` (`packages/backends/render-pixi/src/three/cutaway.ts:132-139`)**: Requesting `Cutaway3D.mode: "stencil"` without `fallback: "dither"` unconditionally throws `"requires a stencil attachment"` because `picture.linear` does not allocate a depth-stencil attachment. Similarly, occluded character X-ray silhouettes have no stencil-isolated rendering path.
2. **No smooth multi-pixel selection/silhouette outlines**: Tactical games, editors, and stylized visuals need crisp, arbitrarily wide outlines around selected or hovered entities without the corner gaps and hard-edge splits of inverted-hull extrusion.
3. **Photorealistic-only shading modes (`Surface3D.kind`)**: `Surface3D.kind` supports only `basic`, `standard`, and `physical`, leaving cel-shaded/anime games without stepped 1D ramp diffuse shading, stylized anisotropic hair bands, shadow tinting, or full-screen depth-normal ink outlines.
4. **No unified dynamic surface weather modulation**: Changing weather (rainstorms or snowfall) forces every material to duplicate custom wetness, porosity darkening, raindrop ripple, and upward-facing snow-accumulation shader logic.

# What Changes

- Add a thin exterior shadow to visible models and primitives. Reuse the opaque surface and output passes for a two-pixel filter so a group of equipped parts can read as one silhouette.
- **True depth-stencil attachments for `Cutaway3D.mode: "stencil"` & X-ray silhouettes**: Lazily allocate `DEPTH24_STENCIL8` (`depth24plus-stencil8` on WebGPU) on views with active stencil cutaways, X-ray silhouette entities (`Silhouette3D`), or separable SSS, removing the hard error on `Cutaway3D.mode: "stencil"` and supporting clean occluded-character X-ray overlays.
- **Jump Flood Algorithm (JFA) crisp multi-pixel outlines & depth-normal edge ink**: Add `Outline3D` (per-entity color, width in pixels, occluded-line policy) rendered via silhouette mask -> `O(log2(width))` Jump Flood distance transform -> antialiased distance-field outline composite, plus optional full-screen depth-normal Sobel/Roberts-Cross stylized ink edges.
- **Stylized Toon / Ramp PBR (`Surface3D.kind: "toon"`)**: Add a first-class stylized material mode with configurable 1D shading ramp texture or step count, shadow-color shift, crisp specular band / anisotropic hair lobe, and Fresnel rim lighting fully integrated with Takten's CSM shadows, lights, decals, and post-processing.
- **Global dynamic surface weather (`WeatherSurface3D`)**: Add view/scene-level weather modulation applying porosity-aware wetness darkening, roughness flattening, animated upward-facing raindrop ripples, and world-up/occlusion-masked snow or dust accumulation across standard/physical/terrain surfaces.

# Capabilities

### Modified Capabilities

- `system-3d-rendering` — Support real depth-stencil `Cutaway3D.mode: "stencil"`, occluded `Silhouette3D` X-ray passes, JFA `Outline3D` selection outlines, `Surface3D.kind: "toon"`, and global `WeatherSurface3D` wetness/snow modulation.
- `system-rendering-shaders` — Specify `highp` Jump Flood Algorithm distance-transform passes, depth-normal edge detection, stylized toon/anisotropic shading chunks, and porosity-wetness/snow weather injection across WebGL2 and WebGPU.

# Impact

- **Affected packages**: `packages/features/graphics3d`, `packages/core/render`, `packages/backends/render-pixi`.
- **Dependencies**: Zero new dependencies. Reuses the unified depth-normal prepass (`add-spatial-contact-shadows-hiz-ssr-smaa-and-camera-optics`) for depth-normal ink edges and depth-tested X-ray silhouettes.
- **Determinism**: Strictly presentation-only; deterministic screen-space math and zero simulation impact.

# Non-Goals

- Physical fluid puddle accumulation physics or volumetric falling snow/rain simulation (particles and weather emitters handle precipitation).
- Hand-drawn stroke vectorization or non-real-time painterly brush strokes.
