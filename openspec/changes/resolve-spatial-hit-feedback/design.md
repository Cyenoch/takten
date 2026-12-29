## Context

Committed physics casts already expose a collider, surface number, travel and optional world witnesses. Direct simulation data can also describe finite contact regions such as a limb or the jambs of a door. These regions may have no physics body. Display geometry arrives asynchronously and can differ between cameras. A `Decal3D` projects along local negative Z from its front face.

## Goals / Non-Goals

Produce an immutable observation of the struck part at one simulation step. Artists choose the local shapes, material tags, effects and how long to retain observations. The API runs in headless, web, native and mini-game runtimes. Solver ownership, layer selection, dynamic response, shader sampling and the choice of damage remain with their existing owners.

## Decisions

- `@takten/physics3d` exposes `resolveSpatialHit3D` for an ordered list of labelled local boxes and Y-axis capsules. Each volume supplies a prepared world-to-local affine. A segment uses a shared fractional interval through every transform. Only the winning local normal is converted to world space with the transpose of that inverse. A capsule with zero axial length is a sphere. Use `@takten/math` for affine operations and the existing capsule ray solver.
- Committed ray and sweep callers can retain the same hit result with `spatialHitFromCast3D`. Copy borrowed coordinates and preserve the collider and surface tag. A miss has no identity. An initial overlap has identity and no surface to project on. Do not infer a normal from a ray direction.
- `@takten/graphics3d` takes a point and normal structurally from a hit or support query. `decalPose3D` builds a rigid tangent frame, turns the artwork around local Z and offsets by half the projection depth. Users can pool ordinary presentation entities, update their poses when a contact changes and use the renderer's existing material selection and lifetime rules.
- The committed solver remains the source for registered colliders. Giving each transient anatomical region a rigid body or a sensor would change contact lifetimes and the snapshot layout. Display picking depends on view publication and has no headless sample. Renderer ray utilities also give an exit point for interior starts, which would put paint on the far side of a solid.

## Risks / Trade-offs

- Equal hits depend on input order → pass a stable authored order and test the same cast after restoration. Keep full collider identity for committed hits.
- Nonuniform scale and reflection can distort a normal → transform the local gradient and normalize once. Test mirrored and sheared frames.
- A projected mark can reach a neighbouring receiver → set the projection depth and receiver mask for the local material. Preserve the receiver's normal filtering and ordering.
- A large number of candidate volumes can be expensive → precompute static local frames, restrict the candidate set in the caller and allocate results per query, independent of candidate count.

## Migration Plan

Existing casts and drawables require no schema changes. Migrate consumers by capturing the witness once, persisting necessary data in their simulation state and reusing it for particles, sound and projection. Remove frame-time estimates of impact height and surface direction. A consumer can remove its projection without changing the simulation or the physics backend.
