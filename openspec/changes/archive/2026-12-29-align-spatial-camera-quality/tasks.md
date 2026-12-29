# Tasks

## 1. Shared camera policy

- [x] 1.1 Resolve spatial AA and build capabilities in the render contract. Verify automatic, forced and disabled modes against effective samples and all tiers.
- [x] 1.2 Register and document DepthOfField and the shared spatial post decisions. Exercise presentation and game cameras, lens changes, validation, tier and projection exclusions, display order and HDR thresholds through public APIs.
- [x] 1.3 Expose the refreshed view's quality diagnostic. Verify disabled work, missing resources and unsupported passes produce accurate decisions without conflating them with held images.

## 2. Web camera path

- [x] 2.1 Share existing AA sources, tables and notices. Check WebGL2 and WebGPU stills, motion, cut and explicit-mode captures, and verify the selected build omits unused filters.
- [x] 2.2 Apply the depth-guided lens using this view's depth. Exercise foreground separation, projection and clip conventions, capture, held views, admission, release and resource costs on both devices.
- [x] 2.3 Process spatial Bloom before the combined exposure and tone curve. Verify HDR and LDR thresholds, LUT alignment, alpha, mixed cameras, ordering, recovery and the existing planar path using pixel tests. Document the new spatial order.

## 3. Native camera path

- [x] 3.1 Carry resolved settings and resources in the shared ABI. Test stale host rejection, bounded submission and clean interruption.
- [x] 3.2 Reuse the spatial AA, lens and Bloom WGSL and apply ordered color, LUT and vignette. Check Naga validation and native readback for moving edges, coverage, multiple views and effective cost.
- [x] 3.3 Verify build capability selection, per-view diagnostics and retirement after a held output, tier change, resize, replacement and shutdown.

## 4. Inspect and compare submitted views

- [x] 4.1 Apply Decal3D to native opaque and masked receivers using the shared projection, ordered blending and normal fallback contract. Verify occlusion, transformed receivers, layers, dynamic updates, resource replacement, expiry and disposal.
- [x] 4.2 Capture actual material, decal and particle work, including fallback and budget reasons. Show it with the resolved camera configuration in the existing Frame Debugger, including held targets and selection changes.
- [x] 4.3 Run a repeatable WebGL2, WebGPU and native comparison at matching poses, tiers, steps, sizes and exposure. Keep original still and moving frames, numerical tolerances, cost measurements and diagnostic evidence for applied and degraded effects.

## 5. Integrate the camera

- [x] 5.1 Exercise the shared rendering policy with the game's existing camera and opening lens tracks. Verify the sequence can be sought, skipped and resumed, then inspect the first gameplay frame and unchanged simulation replay.
- [x] 5.2 Capture cold and warm costs, live target bytes and device coverage. Validate this change and run the coordinated repository checks and independent review before integration.
- [x] 5.3 Select automatic or explicit quality in the pause menu by keyboard and pointer. Verify the effective tier, device-local persistence, failure handling and independence from simulation and game saves.
