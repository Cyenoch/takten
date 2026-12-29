# Design

## Context

Spatial views render through Three r188 on WebGL2 and WebGPU and the Takten spatial command stream on wgpu. The shared contract currently ranks local lights globally. GPU uniforms and texture unit counts bound that approach even in a long street with little local overlap. Two earlier proposals cover related work on area lights and penumbra filtering. This change owns the concrete cross-device cluster, visibility, shadow cache, probe and inspection contracts.

## Goals / Non-Goals

Deliver bounded per-view work, light moving receivers correctly and explain each rendered view. Preserve fixed-step state and existing tiers. Independent upgrades for rectangular emitters, variable penumbrae and full-scene real-time path tracing have separate scopes.

## Decisions

1. The render package bins sampled local light bounds in screen tiles and positive view-depth bands. Separate XY and Z masks keep the 256-light table small. Orthographic views have constant section and linear bands. Perspective views expand by depth and use logarithmic bands. The fragment shader intersects masks, then checks the exact range, cone, material and shadow. Global lights stay outside the cluster table. A compact path covers sparse scenes. Projection, device generation and world identity belong to the renderer.
2. The graphics3d feature exposes explicit occlusion requirements and probe volume data. Bounded lights can require shadow coverage. Prioritize these when resources are constrained and track suppressed lights. Render occluders from the light. Include off-camera geometry. Preserve keep-shadow cutaways and match masked surfaces. Cache depth with the projection, caster membership, transforms, coverage, deformation, LOD and material revisions. Reuse stable work, refresh the affected depth on movement or removal, and retire resources with the view or device. WebGPU depth copies cover full XY subresources. Partial updates use depth rendering or independent full layers. Native commands carry the same intent as the browser implementations.
3. The media package captures and integrates diffuse response and visibility in deterministic scene space. Bake keys include geometry, transforms, material response, lights and algorithm revision. The graphics3d loader validates the payload. Devices sample signed directional coefficients with geometric visibility weighting, clamp after evaluation, and fall back to the local environment for missing data. Existing lightmaps take precedence. Content owners revoke stale volumes when a contributing object is removed.
4. Extend render diagnostics and the existing editor debugger. Collect expensive point-specific observations only on demand. Include admission reasons, cache invalidations, cluster and probe coverage and measured costs. Reuse the same data for automated real-view captures and compare equivalent outputs.

## View policy and reference captures

An automatic view admits 4, 8 or 16 local lights according to its quality tier. A scene opts into the larger budget with `Environment3D.localLights = "clustered"`. The `direct` reference uses the same ordered selection and budget, with a full local loop. The untiled path includes lights that a backend already evaluates through its physical shadow implementation. Exclude those identities from the clustered contribution.

| Tier   | Expanded local lights | Shared shadow slots | Required spot side | Required point face |
| ------ | --------------------: | ------------------: | -----------------: | ------------------: |
| Low    |                     4 |          1 required |                256 |                 128 |
| Medium |                    64 |                   2 |                512 |                 256 |
| High   |                   256 |                   4 |              1,024 |                 512 |

Resolve each light at the displayed pose. Reject invalid projections after conversion to the stored precision. Give required lights the first compatible slots. Ordinary spots can use remaining slots at medium or high. Ordinary point shadows require high quality. Each point consumes one slot and six views. A required light uses full shadow strength. Suppress it if the visibility test is unavailable or has zero strength. An explicit view or receiver opt-out still allows direct light. Toggling `shadowCache` to false recomputes the reference image with identical quality and occluders.

## Resource limits

The shared CPU mask covers 16 by 9 screen tiles and 24 depth intervals. Each cell in either set uses one 32-bit word per 32 lights. At 256 lights the masks occupy 5,376 bytes per view. Project conservative support bounds in view space. Keep every intersecting light when a region is dense. Test viewport edges, shifted projections, lights enclosing the eye, reverse depth and partial last words against direct evaluation.

Store nine signed RGB coefficients of convolved irradiance in the probe's local frame. Use the displayed affine transform and inverse to place the receiver and orient its normal. For each of eight trilinear samples reject invalid cells and intervening geometry, including cases with multiple separating planes at a corner. Renormalize valid weights. Leave existing indirect lighting intact when coverage is empty. The offline builder owns geometry intersection and content-addressed bake data. A source replacement withdraws the previous contribution, including on failure or out-of-order completion. GPU allocations follow the active volume set and quality budget.

## Verification

Compare door, wall, floor and moving receiver samples at fixed exposure with the source disabled, enabled, and enabled without shadowing. Confirm a lit control point away from the shadow and compare covered receivers away from the filter boundary. Verify static reuse during idle views. Compare every change to a forced redraw through movement, cutaways, demolition, restoration and camera switches. Use the same lights, hardware, resolution and render settings on alternating runs. Separate cold compilation, CPU submission, GPU time when available, frame intervals, resident bytes and uploads. Record the slowest frame and the 50th, 95th and 99th percentiles.

## Risks / Trade-offs

Dense overlapping lights can all survive binning. Keep stable bounded allocation and quantify the worst case. GPU timing depends on the device. Report unsupported timing separately. Shadow layers and probe textures consume memory and sampler slots. Exercise high occupancy, alpha-tested geometry, changed parents, mirrored poses, stacked floors, cutaways, resource replacement and empty scenes. Authoring and presentation need no changes to fixed-step gameplay or private engine content.
