## Context

Box2D 3.2 and deterministic Rapier 0.21.0 solve fixed steps. The feature packages own gameplay semantics. The CLI inspects scene data without starting the solver. The reference workload is 60 Hz with 100 awake cubes and 40 history slots.

## Goals / Non-Goals

Keep constraint edits atomic across Web, mini games and headless execution. Preserve the snapshot layout and existing component APIs. Collision baking, camera rigs and navigation are separate features.

## Decisions

- Use the existing solver bindings. Rapier exposes axis permissions separately from linear and angular velocity (rapier_wasm3d.d.ts, rbSetEnabledTranslations, rbSetLinvel and rbSetAngvel). Reproductions show that permission edits alone keep existing motion. Remove constrained components at the motion boundary while preserving kinematic targets. An asymmetric box with two free rotation axes develops angular velocity on the locked axis during integration. Project that subdivision’s world rotation increment and spin onto the allowed axes, retaining the solved centre of mass and updating native collider poses before capture.
- Compare the incoming gravity with the vector serialized in the solver image. This keeps restoration authoritative without another history cache.
- Reevaluate affected contacts in the solver before integration. Derive events from the existing ordered contact reconciliation so handle changes cannot invent transitions.
- Keep 2D shape and joint invariants in the feature and use scene fixed-array ordering in tools. Reuse installed geometry operations and remove redundant parsing. A second solver or scene codec would introduce conflicting ownership.

## Risks / Trade-offs

Rebuilding a native object can lose warm starts. Exercise live pairs, unrelated contacts, replay hashes and changes made on the same step. Constrain storage with the existing 64,000,000-byte benchmark budget and report timings separately to account for host load. Corrected trajectories can differ from recordings made by older builds.
