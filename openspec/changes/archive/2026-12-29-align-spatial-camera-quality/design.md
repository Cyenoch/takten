# Design

## Context

Three.js 0.188.0 renders the web scene on the PixiJS 8.23.0 device. The existing spatial transfer can apply exposure or ACES before the compositor thresholds Bloom. Pixi then uses tier-dependent transfer functions for color adjustment. The native spatial submission selects the first color pass from a longer chain. Both camera owners, named destinations, the active quality tier and a view's actual geometric sample count already exist.

## Goals / Non-Goals

Resolve optics for the displayed camera and apply them once. Keep preparation, screenshots, replay, editing and ordinary frames on the same rendering path. Preserve original scene radiance for inspection and premultiplied coverage for later composition.

Managed post-program authoring, adaptive resolution, histogram adaptation and volume lookup asset import have their own proposals. This change handles existing texture-strip lookup tables and a bounded single-frame optical filter. Material-specific specular filtering and projection jitter have separate sampling and history requirements.

## Decisions

### Resolve policy at the camera

`@takten/render` registers `DepthOfField` alongside camera effects. The physical stage precedes ordered display readers. A single quality policy takes the owning World, displayed projection, target height and actual HDR capability. A disabled or idle component consumes no pass. The same decisions drive frame diagnostics, extended with actual destination samples, reader admission, binding readiness and backend support. A held view reports no new work.

Use the existing per-destination `aa` policy on both renderers. Automatic mode follows effective geometry samples this frame. At one sample, low selects FXAA and medium or high selects SMAA 1x. Explicit selections override automatic choice. Build selection retains only reachable implementations. The shared WGSL and immutable lookup sources live in optional render subpaths, outside the default contract entry. One unjittered frame gives a stable input for direct seeks, cuts, still exports and replay.

### Keep the linear image until display

On WebGL2 (including mini-game hosts) and opt-in WebGPU, use the existing spatial device, actual view inputs and target ledger. Native uses its resolved opaque depth and the same lens parameters. For a perspective shot let `s` be vertical sensor height in metres, `f = s / (2 tan(fovY / 2))`, focus distance `d`, f-number `N` and physical height `h`. The signed radius at forward depth `z` is `h f² (1 − d/z) / (2 s N (d − f))`. Clamp it to the chosen physical radius. A bounded disk gather weights the foreground and background separately. A focused foreground rejects the background while defocused foreground can spread onto farther pixels. Read the existing covered depth under the active standard or reversed convention. Reuse admitted depth, scratch targets and the displayed sample's decision on capture. Report unavailable depth or orthographic projection.

Apply the existing Bloom pyramid to unexposed linear radiance. A threshold at or above one on an LDR target is reported as an HDR omission. Combine environment exposure with the color component's stops, then use the selected tone curve once. Reject two explicitly active curves. Insert interaction outlines after this step. Retain author order within display effects, including vignette and color adjustment. Resolve normalized strip LUT samples at half-texel centers in sRGB display coordinates with interpolation between blue slices. Convert the result to linear for mixing. Unassociate color only for straight-color operations and reassociate after the final sRGB transfer. Preserve the existing planar chain and screen UI.

### Reuse device resources and shader kernels

Three's installed `BokehPass.js` creates and draws a separate depth scene and `BokehShader.js` forces output alpha to one. The installed `DepthOfFieldNode.js` uses independent render targets and interprets focal length as a distance range. The published [postprocessing 6.39.6 package](https://registry.npmjs.org/postprocessing/6.39.6) targets a Three version below 0.188.0 and its [effect composer](https://github.com/pmndrs/postprocessing/blob/main/src/core/EffectComposer.js) owns WebGL render targets. Use the existing device's depth, full-screen materials, graph, tracking and cleanup. Keep the physical disk kernel shared between WebGPU and native, with a matching high-precision GLSL kernel. Retain the existing Bloom and AA sampling patterns and licenses.

The native backend submits the shared settings in the batched frame. Coordinate the version guard with the host ABI update. Reject stale layouts before invoking dependent symbols. Track physical slots by owner and device generation, keeping shared lookup images out of per-view costs. Release unpublished work on partial failure and retire dedicated targets after disable, replacement, resize, scene exit or device loss. The renderer's existing scope owns initialization and teardown. No frame changes simulation components or reads a wall clock for optical state.

### Surface evidence and editor integration

Apply decal color and allowed normals after weather response and before lighting. Resolve coverage and projector data from the current pose and layer selection. Report actual material, decal and particle admissions, explicit fallbacks and relevant limits in the captured spatial view. The existing Frame Debugger selects that camera, World, destination, seat and frame. Reuse the frame report for still and motion comparisons.

## Risks / Trade-offs

An 8-bit linear view has lower precision near black. Test low-luminance coverage separately from HDR highlights. A bounded single-frame gather trades very large defocus for stable cost and independent frames. Measure cold and warm work, retained bytes, silhouette coverage, moving edges, image orientation, repeated captures and resource retirement on each device. Record the actual backend and unavailable measurements.

## Migration Plan

Use the common renderer policy for both game entry points. Make the requested mode and effective tier readable together. The pause menu changes the local presentation preference through the render service. Persist it in a separate device key for this game. Keep the game's saturation, contrast and vignette choices together with the quality-dependent glow. The opening sequence owns lens values and resets its lens on exit. Regenerate component documentation and rebuild the native runtime and host together. Revert the aligned host, runtime and game inputs as one unit if a device fails qualification.
