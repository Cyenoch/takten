# Design

## Context

A model instance already supports one local replacement slot, a presentation writer with timeline invalidation and an opaque depth snapshot. The current spatial shader compiler emits GLSL and WGSL from one checked source. The three spatial targets share the same camera and scene semantics. Other proposals cover full optical water, stylized surfaces and weather accumulation.

## Goals / Non-Goals

Use a reusable managed shore material over a surveyed, horizontal sheet. Keep gameplay water levels deterministic, make water contacts visible at their world position and consume the common ground weather model. Planar cameras, mirror clipping, projected caustics on other surfaces, floating-body dynamics and a numerical wave solver remain separate work.

## Decisions

- **Ownership.** `@takten/graphics3d` owns physical footprint queries, water inputs and camera weather. `@takten/build` prepares a managed shoreline program for the ordinary surface writer. `@takten/render-pixi` and `@takten/render-native` apply weather in the existing lit material stage. A renderer-specific water object would introduce another camera, render target owner and native implementation.
- **Shore.** Keep the mesh, original vertex colors and opaque occluders. Compute optical coverage from the current depth gap, with a bounded slope and distance filter on waves and contact rings. Drive motion from wind and phase in world metres. Use the current opaque color and depth attachments for transmission and a bounded reflection trace. Reject foreground refraction against both camera depth and the water plane. Compose the bed, absorption, directional highlights and reflected radiance in linear light. Apply the material tint to the water body once. Wet-edge coverage and material alpha remain separate. Treat the physical survey and actor support as independent of the normal field.
- **Contacts.** Use a fixed number of strongest active disturbances, including presentation-only rain and recent game interactions. Explicit ages allow pause and backward seeks. Rebind material inputs after a scene, timeline, model or device change. Asset processing derives a compact boundary from the authored water and bed triangles. A higher deck or terrain competes in the regular support query.
- **Weather.** One camera sample drives lit receivers in linear space before projected footprints and lighting. A bounded grid stores local roof height, relief and material porosity. Refresh exposed strips on motion and rebuild on a genuine source change. Supply one uniform block or native frame slice per view. The camera's geometry and directional weather sample belong to presentation. Applications provide actual shelter, independently of visual cutaways. Dynamic changes update values while retaining shader layout.
- **Targets.** Keep ES2022 game code independent of the host. WebGL2 uses high precision. WebGPU and native use the same coverage and material equations. Headless scene tests cover simulation and presentation separation. Pixel checks exercise the actual renderers.

## Risks / Trade-offs

- Reflections are limited to visible, opaque geometry. Fade long rays, screen edges and uncertain hits toward incident sky light. Short rays can miss a narrow post. Independent cameras and transparent foreground layers are outside this sample.
- A finite footprint can lose sub-cell details. Derive its boundary from the clipped survey at build time and test near dry banks, under bridges and outside the editable terrain.
- The weather grid trades spatial detail for bounded cost. Anchor samples in world space, use the local roof height when evaluating a fragment and check movement across cell boundaries.
- A cold shader on the first rainy frame can stall presentation. Prepare the managed material with the scene and maintain a stable weather layout when the camera opts in.
- Concurrent material features share native frame data. Store the view row in the common material extension alongside decals and foliage and validate its extent at the host boundary.

## Migration Plan

Migrate the consumer's existing model slots, bake the compact survey from its final art and use a shared query for water, terrain and decks. Route precipitation and interaction contacts into the same material. Remove redundant height guesses and static surface draws. Keep original source models and their matching terrain archives together during staging. Restore an earlier set as a unit if verification fails.
