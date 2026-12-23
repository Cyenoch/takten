# Design

## Context

See [the proposal](proposal.md). The project runs TypeScript 7.1.2, Effect 4.2.0 and Three 0.188.0. The first workload is a Sunshift canvas and the existing spatial example's portrait texture, then two local seats plus a held target. Target sizes are 1280×720 and 390×844 from `examples/physics3d/README.md:113`. Two players can look at the same simulated actor from different Worlds.

`packages/features/camera/src/camera3d.ts:50` currently sends the authored transform straight to `view3D`. Preparation uses the same collection route at line 90. In 2D, `local.ts:253` already supports interrupted blends. `views.ts:573` uses real time unconditionally. In a headless 400×300 probe with scaled follow, time held at step 1 and a one-second blend from X=0 to 100, five 100 ms frames moved the center to X=50. Preserve that default for existing callers and make the transition clock explicit.

## Goals / Non-Goals

- Resolve a subject, local controls and constraints into a single inspectable shot. Make held images and first-frame HUD projections reliable. Reuse the 2D selection and clock vocabulary.
- Exclude camera rails, automatic director logic, multi-target 3D framing, transparent-wall rendering, networked camera poses and a render-backend orbit controller.

## Decisions

### Preserve one view pipeline

| Owner                               | Responsibility                                                                                        | Evidence and subtraction                                                                                                                             |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@takten/camera`                    | An optional rig component, local orbit deltas, transition state, limits and shot resolution           | `packages/features/camera/src/local.ts:165`, `views.ts:210` and `:517` already select Worlds, viewports and seats. Extend the active choice.         |
| Transform and math                  | Sample a rigid subject frame, handle discontinuities and interpolate pose                             | `packages/features/transform/src/transform3d.ts:142` and `:227`, `packages/math/src/affine3d.ts:198`. Reuse shortest-arc interpolation.              |
| `@takten/render`                    | Publish the resolved canvas view and last successfully drawn texture sample, including its projection | `packages/render/src/contract.ts:102` and `:311`, `view.ts:118`, `view3d.ts:15` and `target.ts:20`. Use existing projection and bounded ray helpers. |
| Optional camera physics integration | Read current solids, witnesses and exclusions                                                         | `packages/features/physics3d/src/queries.ts:15` and `packages/backends/physics3d-rapier/src/queries.ts:246`. Use existing sweeps and overlaps.       |
| Editor, input and capture           | Inspect a frame or record a validated world action                                                    | Share the published sample. Remove separate pick and preview pose calculations.                                                                      |

Keep authored rig data in the camera's World. The default subject is an explicit entity in that World. A local override can name a simulation subject for a presentation camera. Keep transient state per App, World, complete camera and subject IDs, seat and destination. Mark the lifecycle as unbound, tracking or transitioning. Losing a subject clears its history and resolves the camera's own pose. Disposal drops state and pending input.

Use the current `LocalCamera` selection for switches. Offer local orbit input in radians and distance units for a specified view. Route gestures through the existing seat and topmost canvas rules after UI handling. Texture input requires an explicit destination. At submission, capture the same timeline epoch, World restore counts, subject identity and camera and subject transform revisions used by shot history. Match them when accumulating input and when resolving a shot. Drain controls once on successful presentation. Preparation, paused inspection and capture of an already displayed frame are read-only. A held target keeps its last sample and starts fresh on redraw after a discontinuity. Record successful target publication at the render pass that actually wrote the texture. Inferring it from the requested redraw interval fails on skipped passes.

### Resolve a desired shot before protecting it

Use the subject's sampled world position and rigid orientation. Pull the pivot offset through the declared world or subject frame. A follow offset supplies eye position. Orbit uses yaw about +Y, pitch about local right and positive distance. Clamp distance and pitch before constructing the look basis. Reject inverted limits and singular authored bases. Retain a finite prior right vector at an allowed pole, with a canonical perpendicular on the first frame. The camera looks down local −Z.

Smooth at most once with the selected frame clock. A scaled hold freezes time-dependent motion. A single-step seek uses the existing one-step interval. For compatible shots, retain the current framing and lens on interruption, then ease toward the moving destination using the current aspect. Interpolate vertical perspective angle or full orthographic span and valid clip planes. The source orientation and its negation describe the same turn. Cut on incompatible projection, World, destination, dimension or ownership. Reuse the 2D pre-shake pose for an interrupted planar blend and apply shake once. Existing planar blends default to real time. New spatial blends inherit the rig clock unless explicitly set.

### Protect the final shot, including the near rectangle

For near distance `n` and aspect `a`, half-height is `n × tan(fovY / 2)` for perspective or half the orthographic span. Use a box centered `n / 2` forward of the eye with half-extents `(a × halfHeight, halfHeight, n / 2)` plus the selected margin. For the final blended orientation sweep this fixed-orientation volume along the pivot-to-candidate displacement, starting with the same center offset at the pivot. This conservative enclosure has a predictable cost and protects the eye and corners. Orthographic protection is opt-in because broad map views can enclose a large fraction of a level.

Filter layers, ignore sensors and exclude the specified subject bodies by complete ID. Check the start volume, including zero travel. Shorten to the first contact immediately. Ease only outward up to the current safe distance and check the final pose after every lens, aspect or blocker change. Recheck a previous clear pose before reusing it. If the start is blocked and that pose also fails, show a finite collapsed shot and report the obstruction. A missing configured provider is an authoring error. Before `Physics3D.stepIndex` exists show the desired pose with an uncommitted status. Report the resolved collider, distance and sample step. A wall separating the last and current viewpoint during a cut requires no simulation intervention.

The edit viewport builds an App with `includePresentationComponentsInPreview()`. Its Rapier backend exposes `Physics3D.preview` for the current expanded World. Reuse collider definitions, hierarchy composition, catalog shapes, query filters and pairwise casts. Rapier 0.21 populates its broad phase during simulation, so the preview scans standalone colliders at their authored world poses. Replace the preview scene when definitions or poses change and release it with the device. Resolve outward movement immediately at zero elapsed time and omit the simulation step. During Play the normal committed query contract applies.

[Three r188 OrbitControls](https://github.com/mrdoob/three.js/blob/r188/examples/jsm/controls/OrbitControls.js#L699) owns an object and event-driven camera update. [camera-controls](https://github.com/yomotsu/camera-controls/blob/e541737375d12851358bda940611872ec796fcf0/src/CameraControls.ts#L301) uses render meshes and corner rays. Neither can establish authoritative collision against invisible physical proxies or keep held texture picks aligned across backends. Use the existing renderer-independent contracts. No new dependency.

### Resolve planar coordinates at first display

Extend the existing rendered view selection with explicit World, full camera ID and destination. A missing published result stays absent. For initial layout accept a supplied provisional pose, logical canvas size, viewport, bounds and insets through `cameraView` (`packages/features/camera/src/view.ts:267`). Use the same matrix for `worldToScreen` and `viewWorldRect`. Subtract the viewport origin only for viewport-local output. This avoids reconstructing projected points from an axis-aligned bounding box, which loses rotation. Existing primary-view calls keep their defaults. Explicitly typed 2D queries reject a 3D selection.

## Risks / Trade-offs

- Same-tick restore can reuse a stale shot → clear tracking through restore and timeline hooks, parent/teleport discontinuities and full destination identity. Retain held image metadata until its image is replaced or released.
- A wide lens or tight doorway produces conservative shortening → show the actual tested volume, blocked origin and distance in the editor. Measure sweeps and recovery jitter on the gate fixture. Device frame cost is **UNVERIFIED**.
- A display-derived action can affect replay → convert it to the existing validated action at input sampling. Replay consumes that action headlessly.

## Migration Plan

Adopt follow on the Sunshift presentation camera (`examples/physics3d/src/renderer.ts:103` and `:323`), preserving game-specific lead and portrait span. Use an opt-in orbit scene to test collision and shot switches. In the downstream 2D arena replace manual view lookup and first-frame projection with the same addressed projection operation. Keep game group weights and HUD margins. Rollback removes the binding and restores authored poses. Verify Web, simulator hosts, desktop, headless and existing 2D cameras through [the tasks](tasks.md).
