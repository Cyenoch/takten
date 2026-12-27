## Context

The standalone runtime uses Bun AOT, SDL, wgpu and the existing native mixer. The native graph rejects DOM-only modules. The first game uses a perspective camera over a two-kilometre valley, multiple actors sharing skeletons, a separate 2D HUD, coarse and fine scene variants, sunlight, local lights and authored ground and water shading.

## Decisions

1. Compile immutable content during publishing. Preserve the logical model path, selected scene names, material slots, animation metadata and canonical node order. Store GPU vertex and index data and decoded image data with verified ranges. Reuse identical texture payloads on the device. Release partially created resources on failed loads.
2. Use the existing graphics components and camera frames. Apply the shared material writer, cutaway state, pose sampler and visibility policy to each active world. Keep pose palettes per presented actor. Key resident geometry by asset lifetime and device. Select a valid visible level before drawing.
3. Own pipelines and depth resources in the renderer scope. Prepare pipelines during loading and keep handles out of simulation state. Batch compatible rigid placements. Write changes to instance and palette buffers, encode the spatial view in the existing native command stream and compose the screen layers once. A resize invalidates sized targets. The native host owns GPU error context.
4. Select native input and audio over the same game actions and bus definitions. Resolve stable sound handles through the loaded resource. Exercise focus loss and pointer release as well as first capture. Report a failed backend initialization through the existing platform error channel.
5. Keep 2D builds free of spatial work. Check both graphs through the CLI. Collect startup, stable-frame and interaction observations separately. A pipeline compiled on one GPU has no portability guarantee across adapters.
6. Draw the HUD from the shared UI tree in paint order. Consume retained mesh chunks for paths and polylines and analytic parameters for arcs and sectors. Use the ink extent for vector overlays whose layout box has zero size.
7. A periodically refreshed output owns its last spatial attachment layout while its texture is live. Views with identical layouts share scratch attachments. A clear replaces that output's claim, and replacing an input invalidates its bindings. Surface-only layouts expire with the frame.

## Alternatives and trade-offs

Reusing the host avoids a second event loop and a second device. Bundling a browser renderer conflicts with the native target contract. GPU-ready buffers use more package space but remove runtime mesh conversion. Share the authoring semantics that both backends need and keep resource creation specific to the selected device. Verify the macOS path with real pixels and controls. Report differences in optional effects separately from gameplay and avoid inferring coverage of other platforms from Metal.
