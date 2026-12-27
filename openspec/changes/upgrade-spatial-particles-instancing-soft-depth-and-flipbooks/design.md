# Design for Instanced 3D Particles

## Cost and ownership

The previous path pooled one scene mesh per admitted blended row. The transparent pass could turn a compatible run back into one draw, after allocating those meshes and charging each row against the drawable budget. The bottlenecks were per-row preparation, scene traversal, material samples and early rejection. The final draw count depends on the other transparent surfaces in a camera.

`ParticleDraws` owns a `ParticleBatch` per standard blended output binding. Each binding of an emitter can have its own layer, shape, blend, texture and displacement. Custom programs, beams and destination readers keep their existing paths. Plain opaque meshes use the existing instanced path. Both instanced paths charge one drawable and the actual shape triangle cost per admitted row. The deterministic sample index is `floor((slot + 0.5) * requested / admitted)`. A tier or binding limit on individual drawables still applies to individually drawn outputs.

The batch snapshots TRS and linear RGBA once per frame. Each submission owns a dynamic instance matrix, an RGBA instanced color attribute named `tkParticleColor`, and optional `tkParticleVelocity` and scalar `tkParticleFrame` attributes. Both renderers consume RGBA through the native vertex color input. Power-of-two capacities grow on demand. After 120 frames at half capacity or less, resize according to the last peak across all cameras and retire unused trailing buffers.

The scene owns the shape's index, positions, normals and UVs. On retirement, dispose the mesh while Three.js can still identify these attributes as geometry inputs, detach the borrowed attributes and index, then dispose the private geometry and release its ledger entry. This order lets the WebGPU renderer remove its render object without destroying another draw's shared vertex buffer.

## Per-camera ordering

For each camera, cull individual rows against conservative world-space bounds. Project surviving centers onto the camera's depth axis and include them in the same ordered list as glass, models, custom programs and destination readers. `DrawOrder` reuses typed index buffers. Each row keeps a reusable record with its binding, index, depth, radius and winding. Ties use the existing explicit order, world, entity or binding, then mesh or row index.

An entirely additive particle list can use emitter order. In a mixed list, group additive rows only inside consecutive runs bounded by other surfaces. Adjacent rows from different bindings share one draw when the shape geometry, material binding, layer and winding match. The material binding includes the blend, source alpha, texture, lighting, billboard, sheet and depth settings. Each row retains its source transform, color, velocity and frame. Three.js selects front-face winding per draw, so a reflected run factors the reflection into its object matrix and transforms its bounds accordingly.

The contributing binding with the lowest stable sort identity owns the submission buffer, even when another camera reverses the order. The first upload initializes the complete buffer. Subsequent uploads write only the visible prefix for that camera. Frame diagnostics report admitted rows by binding and count physical draws, instances, uploads and reallocations once per run. The final color pass adds every contributing source to `FrameSubmissions.particles` after Three.js confirms submission. Layer masks and frustum culling apply before attribution. Coverage uses a conservative box per visible run. Particles carry no ECS pick identity. A glass surface between particles retains its own pick target. WBOIT can bypass this depth order once the separate transparency change supplies the view policy and resolve pass.

## Billboards and trails

The vertex shader maps the rolled billboard basis from view space into the batch's local space. Velocity-stretched billboards project world velocity onto the camera plane. Their height is `max(minLength, abs(size.y) + projectedSpeed * stretchScale)`. Projected speeds below `1e-4` use camera up. The conservative culling radius uses full world speed. Local emitters apply anchor rotation and scale to velocity and exclude translation.

A ribbon or sampled strip accepts either a second edge or a full width in world units. Centerline vertices carry a tangent and signed half-width. Adjacent points supply tangents within one continuous run. Repeated points are skipped, a hairpin uses its outgoing tangent, and breaks reset both tangents and UV distance. The shader crosses the tangent with the view direction and chooses a finite perpendicular when the directions coincide. Orthographic views use parallel rays.

## Soft depth

A visible, bound consumer with `softDepthRange > 0` requests the view's existing opaque depth input. Each view shares one capture across consumers. The view copies or resolves the required attachments after opaque rendering and before transparency. WebGPU multisampled depth uses a separate resolve pass. Opaque geometry is submitted once. Zero range, a hidden layer or a fully culled emitter adds no capture. On a skipped capture the device reports `softParticles`, sets inverse range to zero and leaves ordinary depth testing active. The WebGPU binding uses a valid placeholder while the shader skips the read.

WebGL2 uses high-precision fragment arithmetic and the inverse projection. Standard clip-space depth uses `2 * depth - 1`. The reversed-depth branch uses the sampled value directly. WebGPU uses Three.js `getViewPosition`. Both compute `smoothstep(0, 1, (particleZ - sceneZ) / softDepthRange)` in view space. Applying that factor to the associated output once attenuates additive RGB as well as alpha. Custom programs can use their existing `depthGap` input.

A screenshot repaints the published frame. A view can reuse only its own completed opaque input from that frame and device. An admitted input drawn with editor helpers is redrawn once without helpers, then reused for subsequent screenshots. Repaints preserve the original admission decision and consume no extra capture budget. Frame changes, target replacement and device loss invalidate previous captures. The snapshot preserves the depth convention selected for its view.

## Flipbook and remaining shading work

A top-left, row-major sheet uses a finite scalar cursor clamped to the frame range. Optional blending interpolates the two adjacent frame samples in linear space. Clamp each UV inside a half-texel inset of its own tile. Sheet sampling explicitly uses level zero so a mip containing neighboring tiles cannot contaminate an edge. Ordinary particle textures follow the existing sampler policy.

The proposed flow option reads motion vectors as data, offsets the first tile by `-flow * fract(frame)` and the second by `flow * (1 - fract(frame))`, then applies the same tile clamp. The proposed smoke model uses energy-normalized diffuse wrap and a Henyey–Greenstein forward-scattering term from the primary directional light, including shadow visibility. These options require separate shader and pixel coverage.

## Measurements

With six bursts of eight Suncrest muzzle embers at 1/60 s intervals, the original renderer admitted 8 of 48 on low quality and 32 of 48 on high. The instanced path admitted all 48 on both tiers. In the isolated high-tier scene the previous 32 row meshes plus one merged mesh used seven material objects. The new path used one mesh and one material. Both paths submitted one particle draw.

In a low-tier control, two emitters interleaved 200 transparent billboards each in depth. Grouping by binding alone produced 400 draws per camera. Merging adjacent compatible rows produced one draw per camera and two when a glass plane separated the rows. WebKit WebGL2, WebKit WebGPU and Chrome WebGL2 each uploaded 40,960 bytes for the first view (512 slots) and 32,000 bytes per subsequent view (400 visible slots). The control traced the instance matrix and RGBA array buffers at WebGL `bufferData` and `bufferSubData` and WebGPU `queue.writeBuffer`.

A WebKit control used one opaque plane and 128 moving blended billboards, high quality, 128 × 128 pixels per view, 72 warm-up frames and seven groups of 36 measured frames. CPU times below are medians of group means for `app.frame`, with a GPU completion wait outside each timed interval. They describe this scene on the test host.

| Backend | Views | Previous CPU ms | Instanced CPU ms |
| ------- | ----: | --------------: | ---------------: |
| WebGL2  |     1 |           0.194 |            0.111 |
| WebGL2  |     3 |           0.444 |            0.222 |
| WebGPU  |     1 |           0.250 |            0.167 |
| WebGPU  |     3 |           0.583 |            0.278 |

Each default or zero-range view recorded four draws, 261 triangles and zero captures. A range of 0.6 added one capture and one draw of the two-triangle plane per view. The `spatial-particles` pixel group checks single and multiple views, transparent barriers, buffer lifetime, floor intersections, screenshot replay, camera and device replacement, and sheet boundaries.

The same 43 pixel checks passed on WebGL2 and WebGPU in an isolated reversed-depth run. The probe enabled Three.js `reversedDepthBuffer` and checked `camera.reversedDepth` after rendering soft consumers. On WebGL2 the host provided `EXT_clip_control`. Three.js r188 resets the depth mode in `resetState()`, so the probe reapplied `state.buffers.depth.setReversed(true)` and `setClear(1)` after entering Three.js and restored `setReversed(false)` before returning the context to Pixi. The production renderer now uses reversed depth on WebGPU and on WebGL2 with clip control and a usable floating-point depth attachment. Other WebGL2 devices keep standard depth.
