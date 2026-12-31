# Design

## Context

See [the proposal](proposal.md) for the author workflow. The existing motion strip fits a small set of times to one named camera. Repeating that call for each direction changes scale with the silhouette. The motion sampler already resolves model targets and sockets. The atlas and Pixi backend already restore trimmed frames. The missing link is a reproducible mapping from a source pose to a particular displayed sprite.

## Goals / Non-Goals

The first release covers orthographic, base-color frames, authored contact intervals and recorded movement. It must work for a single rigid prop as well as articulated actors. Automatic pose correction, material authoring and a new runtime locomotion controller are outside this change.

## Decisions

### Resolve the whole subject once

The media tools own the bake. Editor, CLI and MCP use the same selection, request schemas, diagnostics and artifact limits. Resolve the selected live or disk revision through the session. A model selection includes its evaluated geometry and action. A placement selection resolves prefab overrides and a reviewed list of socket attachments through the scene and animation contracts. Include transforms, facing, attachment bindings and source digests in the candidate. Reject missing bindings or cycles at the responsible path.

Use stable action and node identities in the recipe. Hash the canonical recipe, resolved inputs and tool versions. Keep the session revision as a write precondition outside the content hash so saving an identical model preserves frame identity. Keep time stamps, temporary paths and machine identifiers out of generated files.

### Plan first, render in bounded batches

Use a fixed camera basis, Y-up and explicit signed headings about the model's ground pivot. Zero retains authored facing. Rotate the evaluated subject and attachments together, preserving depth, handedness and winding. Share the motion strip's pose, skin, morph, material and raster routines. Keep the short strip's current fit for its existing callers.

1. Enumerate samples in declared action, heading and time order. Sample a loop on the half-open interval from zero to its duration. Give one-shot poses explicit holds including the terminal pose. Convert cumulative time boundaries with the animation compiler's rounding and derive durations by subtraction. Reject collapsed intervals with the relevant sample indices. At 60 steps per second, 18 images over 0.6 seconds span 36 steps or 36,000 animation ticks.
2. Measure projected extents relative to the ground pivot over the entire set. Reserve the declared outline and padding on each edge. Compute one scale and anchor from those limits, or check an author's locked scale and anchor and report the worst excess per edge. A one-frame request uses the same plan as the full set. Per-frame centering would erase the displacement under inspection.
3. Rasterize at that scale with the existing CPU path. Composite attachments in the same depth pass. Bound each batch by the strip limits of four poses, 1,048,576 output pixels and 4,194,304 vertex or index samples per row. Count total work, pixels and output bytes against the request budget as well. Discard pose geometry after use and check cancellation between batches. Recomputing poses bounds resident memory.
4. Emit PNG frames, ordinary `Sprite.texture` clips and a tool-side record of logical size, pivot, direction, timing, source and pixel digests. Delegate trimming and pagination to the normal atlas build. Check reconstruction in logical coordinates and report actual page sizes, padding, extrusion and decoded texture bytes. Compare 224 × 168 and 128 × 96 on the same subject before selecting a project preset.

### Preserve contact evidence

Extend media contact sampling with explicit heel, toe or other socket intervals, a support frame and a normal. Unwrap times across a loop seam. Keep overlapping feet separate. Use the same root extraction convention as playback. Compose the in-place pose with applied actor motion exactly once, then transform into support space. Compare each sample with the first confirmed contact. Report tangential displacement, signed height, unrounded camera projection, coverage and the time of each raw peak. Missing pixels from occlusion leave geometric evidence available.

Offer a travel estimate only for a confirmed, straight, constant-speed plant with a known travel axis and support. Use the median of pairwise along-axis displacement slopes against unwrapped cycle phase. Subtract that drift per cycle from the trial travel. Preserve raw peaks and show the largest residual after removing this trend. Minimizing the largest error alone can spread one bad key across a sound walk. Require at least four distinct observed times, a strict majority of slopes agreeing within the declared measurement tolerance, and agreement across simultaneous supports. Withhold a suggestion for interrupted motion, uncertain contact, excessive sampling cost or conflicting evidence. Always give the reason and measured range. A prop or flying actor can skip contacts entirely.

### Inspect in place

Animate owns the selected subject, action, direction, time, zoom and comparison framing. Use its toolbar to switch source, baked and previous views. Show the current heading and sample through the selector and existing playhead. Use timeline spans for confirmed plants and a selectable mark for the worst sample. The inspector shows the selected measurement and folds detailed samples. A nearby question mark exposes gestures and units. Keep conflicts, clipped bounds and edit consequences visible. Hover and help preserve layout.

Selecting a peak seeks to its exact time and reveals the socket target and ancestor tracks. Preserve that position when testing a change through existing conditional motion commands and undo. Keep the accepted generation available for comparison and label stale results. Cancel work on selection change or close and accept only results belonging to the current request and source.

### Publish and verify through existing consumers

Stage an immutable generation outside asset discovery under the project boundary. Verify decoded frames, compiled clips and their references before switching the accepted generation. Use the existing guarded project write path for a single generation manifest, with stable logical asset names resolved from the accepted manifest during import. Readers pin one generation for a build. Recheck source and previous output digests under the write lock. An identical retry reuses the complete generation. Retire only owned, unchanged files after publication and after readers release them. In-place replacement of separate PNGs and clips risks a mixed build. Effect scopes own temporary files and cancellation. Return paged summaries and artifact handles within the tool response limit.

Playtest inspection joins the recorded simulation step and presentation time to the actual held texture, actor transform, support, camera, trim offset and final pixel rounding. Reconstruct the intended contact through the same logical anchor. Report peaks at texture changes and across all displayed frames separately. Compare the source, packed reconstruction and rendered placement to isolate pose, packing and cadence errors. Preserve incomplete ranges when the trace lacks evidence. Keep inspection read-only and out of simulation and production bundles.

## Risks / Trade-offs

- Small silhouettes can lose weapon tips or outline detail. Review game-size frames against both backgrounds and compare integer zoom at the same origin.
- A moving platform, turn or collision can resemble drift. Record applied movement and support transforms and reject an ambiguous suggestion.
- Repeated fitting can make scrubbing slow. Reuse a plan only for matching inputs and settings, prioritize the current sample and bound pending work.
- An old generated file can be edited by hand. Stop publication on a digest conflict and identify the affected path.

## Migration Plan

Exercise the spatial fixtures through the normal Web, WeChat and Douyin builds before migrating Eggsplode. Compare chest timing, pivot, lid travel and outline with the existing art. Replace its dedicated strip slicing after acceptance and verify existing hop compensation on recorded movement. Preserve the previous generation through validation. Roll back by selecting that generation and rebuilding the same texture and clip paths. New recipes are opt-in and existing imported strips and runtime sprite assets retain their contracts.
