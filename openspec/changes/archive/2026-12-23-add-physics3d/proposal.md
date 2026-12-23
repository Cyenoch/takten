# Proposal

## Why

Takten can draw a moving platform and pick its visible surface. A game still needs a fixed-step simulation to carry a character, stop a fast projectile and replay the exact collision that opened a gate, even on a server with no renderer.

## What Changes

- Add opt-in 3D rigid bodies, compound colliders, sensors, collision filtering, continuous collision detection, joints and a kinematic character controller. Give games stable contact events and ray, overlap and sweep queries at a documented step boundary.
- Use the simulation World's spatial transforms. Author simple shapes directly and reference convex hulls, fixed heightfields or triangle surfaces for terrain and irregular objects. Visual meshes, animation and camera visibility can change independently of the physical shape.
- Preserve the entire solver state through saves, replay seeks, rollback and late joins. Expose the committed step, active contacts and snapshot cost to inspection tools.
- Let mini games put imported WebAssembly modules in a local subpackage. Takten loads the package on first use during startup, before the first physics step. Games can use the same backend selection on every target.
- Exercise the feature in a separate playable 3D example. Push a crate onto a pressure plate, cross a moving platform and pass through a hinged gate. Verify the same run headlessly.

## Capabilities

### New Capabilities

- `system-physics3d` owns simulation, movement, collision queries, events, constraints and the backend's state lifetime.

### Modified Capabilities

- `system-ecs-determinism` defines shared spatial transform registration, fixed-step pose ownership and restore identity.
- `module-scene-prefabs` defines authoring, validation, instance-local joint references and physics edits.
- `module-build-packaging` defines opt-in physics dependencies and local delivery of imported WASM.
- `module-playtest-replay` defines physics inspection, recorded edits, rollback and recovery at an exact step.
- `module-editor-launcher` adds collider and constraint inspection in the existing spatial viewport.
- `module-cli-mcp` adds shared, bounded physics queries and diagnostics.

## Impact

`@takten/physics3d` supplies the ECS contract and authoring entry. `@takten/physics3d-rapier` supplies the first backend, pinned to `@dimforge/rapier3d-deterministic@0.21.0`. The transform package, project configuration, build pipeline, playtest tools and package release checks gain the integration points described in the [design](design.md).

Existing games opt in explicitly. A project enabling simulation physics acquires a new World layout and must version its saved Worlds and multiplayer sessions accordingly. The [tasks](tasks.md) start with a public game build, cross-runtime restoration and actual mini-game loading before expanding the feature set.
