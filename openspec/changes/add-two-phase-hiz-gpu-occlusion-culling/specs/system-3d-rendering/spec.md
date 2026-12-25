## ADDED Requirements

### Requirement: Two-Phase Zero-Popping Hi-Z Occlusion Culling on WebGPU

On WebGPU views with occlusion culling enabled, the 3D renderer MUST execute a two-phase Hi-Z GPU occlusion pass using `drawIndexedIndirect`: Phase 1 renders previously visible opaque batches and builds the current-frame Hi-Z pyramid, and Phase 2 tests remaining in-frustum AABBs against the fresh Hi-Z pyramid and draws newly revealed geometry in the same frame.

#### Scenario: Occluded buildings behind a hill are skipped without CPU readback stalls

- **WHEN** 500 static props sit completely behind an opaque ridge in a WebGPU view with Hi-Z occlusion culling enabled
- **THEN** Phase 1 and Phase 2 compute culling skip occluded AABBs entirely on the GPU without calling `mapAsync`, while reporting occluded batch counts in frame diagnostics

#### Scenario: Instant camera cut reveals hidden objects with zero 1-frame popping

- **WHEN** the camera teleports or cuts instantly behind a wall that occluded geometry on the previous frame
- **THEN** Phase 2 evaluates all previously hidden in-frustum objects against the current frame's Hi-Z pyramid and renders every newly visible mesh on the exact cut frame

### Requirement: Zero-Stall Conservative Occlusion Culling on WebGL2

On WebGL2 views with occlusion culling enabled, the renderer MUST cull occluded large chunks and static volumes conservatively without blocking the main thread on GPU query readbacks, automatically bypassing stale occlusion tests across camera cuts or rapid teleports.

#### Scenario: WebGL2 never stalls waiting for synchronous occlusion query results

- **WHEN** a WebGL2 view enables occlusion culling on dense static geometry
- **THEN** occlusion visibility uses either coarse software Hi-Z evaluation of major occluders or strictly non-blocking asynchronous query availability checks, never blocking on pending results

### Requirement: Shadow-Caster Receiver-Intersection Culling

Before rasterizing directional or local shadow maps, the renderer MUST cull shadow casters whose bounding volumes lie outside the intersection of the light frustum and the visible camera receiver volume extruded toward the light.

#### Scenario: Behind-camera casters unable to cast shadows into the viewport are skipped

- **WHEN** a directional shadow caster stands outside the camera view such that its projected shadow falls completely behind the camera frustum
- **THEN** the shadow pass excludes that caster while retaining off-screen casters positioned between the sun and visible receivers
