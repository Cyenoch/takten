# Proposal

## Why

The same spatial camera loses its vignette and lookup table on native, and a single-sample native view lacks the spatial edge filter available on the web. A camera that maps highlights before Bloom also changes which objects glow when exposure changes. Authors need the same optical controls and evidence of what each view actually drew.

## What Changes

- Share spatial quality decisions across WebGL2, WebGPU and native, including effective geometric samples, deterministic display anti-aliasing, tier limits and reasons for omitted work.
- Add a perspective depth-of-field component using camera distance, aperture, sensor height and a bounded physical blur radius. Respect cuts, held cameras and independent view destinations.
- **BREAKING** Process spatial Bloom before exposure, select a single tone curve and apply display grading, strip LUTs and vignette in linear light. Reject conflicting tone curves. Keep the established order of planar effects.
- Extend native frame submission and resource accounting for camera effects. Report projected decal, material and particle consumption and expose evidence in the Frame Debugger.
- Compare stationary and moving views at the same simulation step, pose, tier and extent. Migrate game renderer selection and the opening camera to the shared policy.

## Capabilities

### Modified Capabilities

- `system-3d-rendering` gains shared camera optics and projected surface behavior.
- `system-rendering-shaders` gains an ordered spatial color contract, common edge filtering and per-view diagnostics.
- `module-native-desktop` gains camera pass submission and resource lifetime requirements.
- `module-editor-launcher` gains inspection of submitted camera quality and surface work.

## Impact

`@takten/render` owns camera data, policy and shared shader sources. `@takten/render-pixi` and `@takten/render-native` execute the policy on their active device. The native host consumes the coordinated versioned frame layout. Build selection, camera authoring, diagnostics and the editor follow these contracts. Game code keeps its own art direction and lens tracks.

This change delivers the built-in camera subset of `unify-linear-spatial-post-processing` and the depth-of-field subset of `add-spatial-contact-shadows-hiz-ssr-smaa-and-camera-optics`. Those proposals retain managed multi-entry post programs, adaptive resolution, automatic exposure and volume LUT assets. `improve-spatial-shading-antialiasing-and-fidelity` retains material variance filtering and offline mip processing.
