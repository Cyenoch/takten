# @takten/physics3d-rapier

Select `physics3dPlugin({ backend: rapierPhysics3d() })` after the transform plugin. See the [runnable headless entry and gameplay API](../../features/physics3d/README.md). The backend instantiates its WASM through the current platform during App construction. Each App owns a separate Rapier world and releases it with the App scope.

## Version and compatibility

The package ships a matched deterministic Rapier 0.21.0 binding and WASM in `vendor/`. Workspaces, builds and published games use these files directly. The SHA-256 in `src/identity.ts` identifies the uncompressed binary for bundling and replay. The serialized world, handles, committed definitions, contacts and character motion share a bounded Arena image. Requests queued for a later step live in a separate resizable Arena resource.

Changing the solver, image format, image capacity or collision catalog changes the World layout. Physics3D v6 rejects earlier checkpoints and recordings. Regenerate them with the matching build, or keep a recording with its original build. For a new simulation version, migrate game-owned progression and spawn a new scene. Recover a failed solve from a valid checkpoint. Replace the runtime generation if the native module traps. Use `physics.stats()` to distinguish used image bytes, reserved capacity and shared WASM linear memory.

The v6 image stores the complete Rapier snapshot between the handle tables and the variable contact and character records. It pads the snapshot on the left to a four-byte boundary and reverses the order of the 32-bit words. This keeps unchanged terrain at a fixed distance from the end on the same history pages as contact records grow or shrink. Restore verifies the full image, reverses the words in the isolated candidate and passes exactly the original bytes to Rapier.

### Rebuild the binding

Only maintainers regenerating the files need Rust 1.98.1 with the `wasm32-unknown-unknown` target, wasm-bindgen CLI 0.2.121, Binaryen 134.a and Bun 1.5.0. From the repository root, run `bun packages/backends/physics3d-rapier/native/build.ts --check` to compare the build with the checked-in files. Omit `--check` to regenerate them and copy the reported WASM digest into `src/identity.ts` when it changes. Release the matching JS, types, WASM and identity together.

The script verifies the upstream archive, builds the deterministic TypeScript binding against the locked Rapier 0.36.0 release from the same commit, and adds `native/query_buffers.rs`. The query methods write candidates, witnesses and normals into caller storage. Shape and rotation updates reuse exclusively owned scratch. The Rust allocator counts allocations and reallocations, and the generated JS counts native result wrappers at creation. `queryStats()` reports their deltas for public queries, including allocations freed before return. Scene preparation, prediction and the solver have independent lifetimes.

### Fixed cover and prediction

The [static motor](../../features/physics3d/README.md#predicting-a-motor-against-fixed-cover) uses Rapier's kinematic controller for sweeps, sliding, slope limits and steps. The installed 0.21.0 binding takes a collider handle and the broad and narrow phases. A separate controller on the live World would still need to move a live collider to replay a checkpoint.

At a ramp edge, a moving leaf in Rapier's spatial index can change the order of simultaneous floor and wall hits. Eligible authoritative motors share a fixed index per membership and filter pair. Predictors on the same device share a separate index per pair, built from the same committed solids in full collider ID order. Each predictor owns its unindexed capsule and movement plan. Detaching the last predictor releases that group's index.

The authoritative step can consume the latest predicted sweep once when the writer generation, committed capsule, pose, previous support state, settings, time step and movement inputs match. The App still solves the complete scene and resolves support and contacts. `queryStats().reusedSweeps` counts those transfers across the device lifetime. Restore discards pending sweeps and bindings.

The image preserves committed controller settings, jump levels, selected capsule height, support normal and first contact across restores, including snapshots taken with pending edits. Each motor profile adds 108 bytes plus a four-byte presence flag per controller. Derived indexes and predictor handles live only in the device scope.

Run `bun test packages/backends/physics3d-rapier/src/staticMotor.test.ts` to compare replayed capsule motion with live controllers on platforms, slopes and ledges.

### Dense fixed scenery

Use a named [fixed compound](../../features/physics3d/README.md#collision-geometry) for nearby boxes and cylinders that share a surface, lifetime and collision policy. Keep a separate collider for each independently interactive object. During a fixed index rebuild, Rapier supplies the committed geometry for each collider. Each index still owns its own broad phase, capsule handles and controller.

The following headless measurements use a four metre terrain grid, 10,000 solid trunks, 300 buildings of 20 boxes, 2,200 cover boxes, 32 moving characters, 32 sensors, eight dynamic bodies and four joints. The grouped variants use 100 m regions for trees and cover and three colliders per building for walls, floor and roof. Each run on an Apple M5 Pro with Bun 1.5.0 warmed up for 16 steps, then sampled 96 steps and ten restores. Durations are p50 / p95 milliseconds. Motion includes 32 predictions and the App step, including capture. Restore measures the World alone. The last column times rebinding and advancing all 32 predictors before the next step.

| Grid and placement    | Peak image bytes |        Motion |     Capture |       Restore | First predictions |
| --------------------- | ---------------: | ------------: | ----------: | ------------: | ----------------: |
| 500 × 500, individual |        9,487,216 | 10.99 / 13.52 | 3.56 / 4.07 | 15.43 / 26.73 |     66.24 / 85.39 |
| 500 × 500, grouped    |        4,992,784 |   5.59 / 7.88 | 2.39 / 3.14 |   4.76 / 9.72 |       6.44 / 7.76 |
| 512 × 512, grouped    |        5,050,212 |   7.07 / 9.75 | 2.94 / 3.89 |  5.48 / 16.89 |      7.99 / 14.53 |

These figures describe one local workload. Size `imageBytes` for the busiest supported scene, including transient bodies and active contacts. Account separately for rollback history, hashing and rendering. A 60-slot page-shared history peaked at 93,355,052 bytes for the 500-cell grouped scene. Replaying the same inputs with zero, one and 32 predictions preserved each authoritative frame hash, including a run with dynamic body replacements.

Rapier 0.21.0 can select the wrong cell for rays close to a grid line, even on a 512 × 512 field. Terrain rays use Rapier's candidate set and committed pose, then traverse the crossed cells of the finite catalog grid in order. They use the same triangle diagonal as `heightfieldMesh` and return the first crossing and its face normal. A small sphere can miss a remote slope even against an isolated native triangle. Sphere sweeps and overlaps use those same cells, expanded by the query radius. A sweep projects onto a triangle face or intersects its finite edges and vertices. Upright motor probes use the cap radius plus the configured skin for ground support and head clearance.

The first ray or sphere query retains one sample copy per heightfield geometry. All occurrences, preview, prediction and authority share the copy across restores. A 512 × 512 field uses 1,052,676 bytes for this copy. The device releases it on disposal. The native heightfield still determines solver contacts, character movement, other shape sweeps and the complete rollback image.

## Deployment

To put the module in a local package named `physics`, set the subpackages plugin's `wasm` option in `takten.json`.

```json
{
  "wechat": { "physics": ["wasm/rapier_wasm3d_bg.wasm"] },
  "douyin": { "physics": ["wasm/rapier_wasm3d_bg.wasm"] }
}
```

The build resolves the key against imports actually used by each target. A missing assignment keeps the module in the main package. The platform loads the local package before instantiating the module. A failed download can resume through the startup retry control. A binding failure requires correcting the binary or package configuration. See the project's budget report for main, local and total costs.

## Reproduce the measurements

```sh
NODE_ENV=production bun packages/backends/physics3d-rapier/bench/spatial.ts
bun packages/backends/physics3d-rapier/bench/startup.ts
bun packages/backends/physics3d-rapier/bench/startup.ts --restore
bun packages/backends/physics3d-rapier/bench/window.ts 25
bun packages/backends/physics3d-rapier/bench/window.ts 100
bun packages/backends/physics3d-rapier/bench/window.ts 200
bun packages/backends/physics3d-rapier/bench/memory.ts
```

Apple M5 Pro, Bun 1.5.0, 60 Hz. The fixture has awake unit cubes in 5 × 5 layers, a floor, a sphere on a revolute joint and two input streams. After 120 warm-up steps, each of 60 corrections restores a checkpoint and resimulates eight steps through the network timeline. A separate pass measures advance, reconciliation of ECS definitions, solve and serialization. Durations are p50 / p95 milliseconds. The 100-cube row uses the median of three sequential fresh processes. Concurrent type checking and tests pushed one additional run's p95 to 12.23 ms.

| Cubes |       Advance |      ECS sync |         Solve |     Serialize | Eight-step correction | Allocated 40-slot history | WASM bytes |
| ----: | ------------: | ------------: | ------------: | ------------: | --------------------: | ------------------------: | ---------: |
|    25 | 0.081 / 0.103 | 0.008 / 0.014 | 0.040 / 0.042 | 0.007 / 0.011 |           0.82 / 1.72 |                 3,428,000 |  1,507,328 |
|   100 | 0.282 / 0.335 | 0.025 / 0.031 | 0.143 / 0.151 | 0.028 / 0.043 |           2.68 / 3.56 |                13,583,520 |  2,424,832 |
|   200 | 0.563 / 0.799 | 0.053 / 0.074 | 0.278 / 0.324 | 0.060 / 0.071 |           4.92 / 5.80 |                36,408,480 |  3,473,408 |

CI checks that all 40 checkpoints survive the 100-cube run and exercises restore and disposal. The benchmark reports active pairs, awake bodies, memory use and timings. Compare timings on an idle host. Keep the 100-cube correction below 4 ms p50 and 8 ms p95. Two interleaved Apps using v6 held 46 persistent native allocations and 20 WASM pages after 4,000, 8,000 and 12,000 restores. Disposal returned the count to zero.

A 128 × 128 grid of triangles needed 3,249,904 image bytes. The default 1 MiB rejected it before publication. `rapierPhysics3d({ imageBytes: 4 * 1024 * 1024 })` produced a 3,259,752-byte World. The same samples as a heightfield needed 85,832 image bytes and a 95,680-byte World.

The joint fixture verifies less than 5 mm of vertical anchor drift under gravity and less than 5 mm of excess travel at a 0.2 m slider limit. The CCD fixture launches a sphere of radius 0.05 m at 220 m/s against a 0.04 m dynamic box. With CCD enabled the projectile stays on the incident side during the first step and reports an impact. Without CCD it passes through.
