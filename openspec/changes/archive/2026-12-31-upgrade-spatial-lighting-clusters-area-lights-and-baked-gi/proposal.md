# Why

Windows, ceiling panels and softboxes need a broad diffuse response and a rectangular reflection whose shape follows the emitter and the surface roughness. The existing point and spot lights cannot represent that shape.

The archived `2026-12-29-deliver-spatial-lighting` change established the shared cluster and baked irradiance contracts after this proposal was opened. They cover WebGL2, WebGPU and native wgpu. This change adds rectangular emitters on the two Three.js backends and closes remaining verification gaps in the shared contracts.

# What Changes

- Add `Light3D.kind: "rectArea"` with finite positive width and height in metres. Author a panel using the same transform, color, intensity, layer and priority as other lights.
- Use Three.js r188 Linearly Transformed Cosines (LTC) for diffuse and GGX response, including a finite tangent at normal incidence. Admit 0, 4 or 8 panels per view independently of the local light and shadow budgets.
- Exercise the existing cluster implementation at the viewport and clip boundaries, under both depth conventions, and in views with panels and shadowed local lights.
- Verify moving skinned receivers, partition visibility, signed L2 evaluation and lightmap precedence using the existing irradiance bake and loader.

# Capabilities

### Modified Capabilities

- `system-3d-rendering` — Rectangular emitters, per-view admission and diagnostics. The published local-light and baked-irradiance requirements govern the shared behavior.
- `system-rendering-shaders` — Finite area-light integration, projection-independent cluster lookup and nonnegative diffuse bounce.

# Impact

`@takten/graphics3d` owns the component and authoring rules. `@takten/render` owns budgets and diagnostics. The Pixi backend owns the Three.js integration. Native views report the capability limit for panels. The editor labels the new light kind. All changes affect presentation or authoring and use the installed dependencies.

# Non-Goals

Area-light shadow maps, real-time multi-bounce illumination and deferred shading remain outside this change.
