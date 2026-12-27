# Design

## Context

The renderer already samples centred room transforms and local face rectangles in its per-camera visibility walk. The same world can contain a room with no bounding wall references, a floor shared with the street and characters from another ECS domain.

## Goals / Non-Goals

Use a single authored shape for both visibility and lighting, with independent eligibility. Cover all standard and physical surfaces in the WebGL2 and WebGPU color paths, including games on mobile and desktop. Keep simulation, shadows, depth, picking, transparency ordering and game camera settings independent. Baked bounce light and local reflection capture are outside this change.

## Decisions

- Extend the two presentation components owned by `@takten/graphics3d`. A receiver's optional visibility membership proves whole-object concealment only. Use the displayed fragment position for shading across walls, animated meshes and instances.
- In `@takten/render-pixi`, reuse the interpolated inverses, reject degenerate and off-frustum boxes and prioritize distance to the oriented volume with stable entity ties. Admit at most 2, 4 or 8 nearby rooms and 12, 20 or 32 exterior rectangles across the respective low, medium and high tiers. Prefer nearer rooms and cap each at 12 openings so one complex facade cannot exhaust the upper tiers. Upload one bounded table for the current view, with neither a new render target nor another sampler. Keep the lighting program stable whenever the scene contains interiors. A view with no eligible rooms supplies a zero count and runs no room iterations. A per-receiver program switch would compile on entry and again after an absence.
- Compose the inverse room transform with the camera's world transform on the CPU. The existing view-space position then represents the fragment's world point in each room, independent of depth encoding. Sample just on the visible side using the geometric normal to distinguish an exterior face from a floor on the lower boundary. Evaluate the nearest point on each admitted local rectangle in metric units, take the strongest smooth transmission and combine rooms by minimum sky visibility.
- Multiply the incident irradiance, radiance and clearcoat radiance after ambient, hemisphere and environment accumulation, before Three's physical indirect response. Use the physical lighting chunks on GL and the lighting model's indirect hook on WebGPU. The existing material variants own the bindings for prepared, displayed and captured views, and release them on device loss. A shared WebGPU buffer node identifies each scene table, so a concurrent preparation cannot reuse the displayed scene’s uniforms. Avoid surface AO for this control because its multibounce and specular responses vary with material parameters.
- Three r188's LightProbeGrid bakes and adds spherical harmonic diffuse lighting. It cannot suppress the global specular response or follow dynamic openings without rebaking. Screen-space occlusion cannot see the whole room through a door. The bounded analytical test supports both backends using the installed renderer and the current ECS data.
- Preparing an update after first presentation uses a temporary scene to protect the displayed view and its pick state. Three releases programs with their last live materials and render objects. Keep at most one completed staging scene through the next frame to let that draw acquire the prepared pipelines. Release on replacement, invalidation or shutdown. Failed or interrupted preparation releases its temporary scene immediately. Each view releases its temporary targets immediately. The staging scene also retires its shadow maps before returning control to the caller.
- Three sorts shared uniforms by node identity and retains previously batched local light types when their current count drops to zero. A prepared scene needs the same camera uniform order and local light types as the displayed view. Preserve their layout without sharing light values or adding loops for unused light types.

## Risks / Trade-offs

- At saturation, a nearer room crossing the frustum edge can displace a different room that remains visible. In perspective views, account for nearby competitors just outside the frustum or just beyond a distance tie. Ease the displaced room towards outdoor light and reduce transmission from displaced openings before removing their records. A fixed shader budget bounds both operations. Orthographic views retain exact distance ordering since their screen scale is independent of depth.
- Use the oriented box's support along each frustum plane. A room just outside a perspective view starts reserving capacity within a band of one fifth of its center distance. Use the bisector between closest points for distance ties so distinct floors retain separation across a street. The transition spans 0.6 metres of relative travel and doubles at a shared wall where the occupied room's distance stays at zero. Keep the occupied room's base fraction and move retiring lighting rectangles out along their normals until their full reach clears the surface. The visibility walk uses the authored rectangles.
- Reuse bounds, axes and inverse transforms while the sampled matrix matches. Gather opening counts for competitors and construct lighting rectangles only for selected rooms. The last competing opening is a CPU threshold. Both backends retain the existing table, per-fragment loops and view resources.
- Compute each transition from the current camera and sampled transforms. This supports preparation, teleportation, recovery and interleaved views without a per-camera history. Room membership, opening destinations, reaches and transforms can change between draws.
- The window falloff approximates incident sky. It cannot infer occluders outside the opening. Authors close a blocked opening by setting its reach to zero.
- Parent shear preserves box membership through the affine inverse. Metric falloff uses transformed axis lengths, exact for orthogonal axes including non-uniform scales and reflections. Use orthogonal room transforms for physical distances.
- Backend lighting hooks are tied to the pinned physical model. Exercise actual backend pixels for ambient, diffuse, coated metals, direct lighting and emission alongside depth and recovery tests.

## Migration Plan

An omitted fraction defaults to 1. Existing documents retain their previous appearance. These fields belong to presentation components. A room can opt in independently by setting a lower fraction. Reset the fraction to 1 to disable the effect.
