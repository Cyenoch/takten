## Context

Takten already owns heightfield triangulation, terrain tiles, material samplers, data kinds and transaction history. Reuse those boundaries. The project decides which terrain files to opt into and how authored elevation affects gameplay.

## Goals / Non-Goals

- Edit one selected, transformed terrain in an ordinary scene. The brush works in local surface metres. Its preview follows the mesh, including slopes and cropped tile bounds.
- Preserve artist-authored albedo under surface tint. Keep existing fixed-stride, morph, pick, and shadow behavior.
- This change covers height and surface tint editing. Texture layer synthesis, vegetation simulation and mutation of running physics bodies are separate capabilities.

## Decisions

1. Use the existing centered, Y-up, Z-fast heightfield layout and triangle diagonal. Add an optional array of 24-bit sRGB colors. Base albedo remains the surface material. Convert tints to linear at the render boundary. Provide a canonical height sampler to avoid rendering and gameplay disagreeing at a saddle.
2. Register a validated .terrain.json data kind in graphics3d authoring. Use a single immutable replacement per accepted stroke via EditSession. Draw the tentative stroke from a private preview, commit the same samples, discard on cancellation or change of document. A stroke is an ordered path with a radius, strength and mode. Interpolate gaps and keep a single level target per stroke. Colors and heights preserve unaffected samples. Commands are independent of display cadence for a given stroke.
3. Data files use asset-relative source keys. Keep application registrations isolated. Replace a field by identity. Invalidate stale terrain buffers, including native allocations, while retaining unrelated tiles. Existing names and geometry without paint continue to work. Avoid repeated allocations for a stationary camera.
4. Reuse the viewport camera, pointer capture, command dispatcher, data-file synchronization and history. Handle the active brush before spatial selection. Refuse edits with ambiguous ownership, no source document or an invalid transform. The application derives grounding and traversal from the active heightfield.
5. A scoped editor plugin can supply world translations after the brush publishes its preview and before the viewport samples transforms. It receives the resolved document, edit application and document-to-entity mapping. The project chooses the anchors and can share its sampling rule with Play. The nearest explicit translation wins, including zero on an independently supported child. Each draw replaces the previous offsets. Projects without a provider skip collection and hierarchy traversal.
6. Keep display offsets outside the Arena. The transform package translates the sampled display pose after interpolation in the merged edit World, leaving current poses available for sampling terrain and editing authored values. This lets visibility, shadows and displayed picking consume the usual renderer input on both editor hosts. Keep the pointer projection plane and inverse parent frame fixed at drag start while the visible handle follows the moving prop. Game targets, simulation, document formats and saved scenes need no migration.

## Recorded terrain inputs

Opt in through the project's terrain data kind. The terrain owner projects canonical dimensions and height samples independently of color. It also identifies the named terrain sources and world transforms in compiled display plans. Scene owns composing the authored transforms through display parents and game anchors, so fixed steps can use the same result before presentation loads. Keep this computation independent of frame timing and live renderer state.

Build and Editor Play supply the same normalized data and compiled documents to the recording hash. Collect the sources of placed parts and the project's additional survey names, then include each file once in path order. Existing tables and localization already have dedicated effective runtime projections. A run captures the simulation revision at startup. Reuse the current restart path for incompatible scene edits. Keep a running field when its dimensions or heights change or it disappears. Publish compatible tint changes through the same data-file loader, including deferred subpackages.

## Risks / Trade-offs

Dense JSON grids and large brush paths can increase undo cost. Bound inputs at authoring boundaries, space dabs in terrain coordinates, and use local neighborhoods. Verify stroke cancellation and switching documents while dragging. Reloading the data may invalidate old geometry while other views still draw. Verify resource lifetime on replacement, undo and disposal.

## World-space terrain sampling

Keep ground queries in the math package alongside the source triangles. Reuse the inverse world matrix for all points on a sheet. Sample upright sheets directly. Otherwise clip the transformed world vertical line against the source rectangle and walk it from highest world Y to lowest. In grid coordinates each triangle edge lies on an integer X, Z or X + Z line. Between consecutive edges the vertical distance from the line to the sheet is linear. This uses the full-precision authored grid without constructing a graphics mesh or a physics body.

## Terrain rays and shared placement

Use the same traversal for a clipped pointer ray. Transform both origin and direction into the field's local space while keeping the input parameterization. Visit triangle intervals in increasing ray distance. A front-facing contact can be skipped by a project whose floor or pier replaces that surface. Keep the next valid contact in the same traversal. Compare it with the project's eligible flat surfaces and apply any storey or aim height as a vertical translation of the query. The captured simulation field and the recorded ray suffice for replay.

A prop's authored world basis already contains the transform of every common parent. At the prop's support point the project computes the extra world Y above the nearest shared parent's local zero plane. Use world zero for separate branches. Apply that difference to the visual branch once, in preview and during play. Keep the project's fixed floors and excluded branches at their authored positions.
