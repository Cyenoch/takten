# Spec Delta

## ADDED Requirements

### Requirement: Checkpointed static capsule motion

An opted-in character SHALL be predictable from a committed checkpoint, fixed time step, movement intent and a matching immutable collision revision. Prediction SHALL use the authoritative planar acceleration, braking, gravity, collision filtering, skin, slope, step and ground rules. Placement and grounded status SHALL remain independent.

#### Scenario: Move from the placement checkpoint

- **WHEN** an upright capsule spawns beside cover, commits placement on a floor and predicts its next movement from that checkpoint
- **THEN** the placement step has no planar travel, the checkpoint can be both placed and grounded, and the next step moves once to the same wall clearance as the authoritative capsule

#### Scenario: Replay varied movement

- **WHEN** a seeded 10,000-step run includes diagonal wall slides, braking, acceleration changes, steps, slopes, falling and landing, with one through sixteen steps replayed from sampled checkpoints
- **THEN** replay reproduces the phase and ground decisions at every boundary, p99 position error relative to authoritative motion is at most one centimetre and repeated identical predictions have equal outputs without cumulative drift

#### Scenario: Reposition between unrelated predictions

- **WHEN** two starting points on opposite sides of cover are alternated repeatedly using the same prepared character
- **THEN** each result agrees with an isolated run from that point, including the first ground probe, blocking normal response and acceleration immediately following a dash

### Requirement: Static prediction eligibility and lifetime

Prediction SHALL use only eligible solid fixed geometry from an identified committed scene. It SHALL fail explicitly on missing placement, incompatible geometry, unsupported motion dependencies or invalid state. Predicting SHALL leave the simulation, committed queries, editing preview, event order and saved history intact. Disposal SHALL release all prediction resources.

#### Scenario: Reject changing support and a stale handle

- **WHEN** a profile requires a moving deck or pushable body, a query is requested before its first commit, or a retained predictor is used after teleport rebinding, scene replacement or restore
- **THEN** the caller receives a located eligibility, readiness or lifetime failure before publishing a predicted step and can reacquire against a compatible committed boundary

#### Scenario: Isolate capsules sharing a fixed scene

- **WHEN** two characters with different capsule dimensions use the same interaction groups and one teleports or leaves
- **THEN** the other retains its fixed collision revision and agrees with independent authoritative motion, including when the predicted and applied inputs differ
- **AND** restoring the world invalidates both the predictors and any unpublished sweep

#### Scenario: Keep remote actors outside the solve

- **WHEN** a visual actor, sensor and unrelated dynamic body cross the path while two Apps sharing one backend selection predict independently
- **THEN** the predicted trajectory matches the fixed-only reference, live bodies receive no impulses and hashes, queries, preview and ordered contacts match runs without prediction
- **AND** closing one App leaves the other's predictor usable

#### Scenario: Bound the replay workload

- **WHEN** a warmed target device replays twelve inputs repeatedly and cycles through acquisition, failed preparation, restore and disposal
- **THEN** the twelve-step prediction costs at most 1 ms at p95 and 2 ms at p99 on the declared qualification device, native live resources return to baseline and retained memory stabilizes after warm-up
