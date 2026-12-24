# @takten/physics3d-rapier

Select `physics3dPlugin({ backend: rapierPhysics3d() })` after the transform plugin. See the [runnable headless entry and gameplay API](../../features/physics3d/README.md) and [Frostline](../../../examples/frostline). The backend instantiates its WASM through the current platform during App construction. Each App owns a separate Rapier world and releases it with the App scope.

## Version and compatibility

The package uses the published bindings and binary of `@dimforge/rapier3d-deterministic@0.21.0`. SHA-256 of `rapier_wasm3d_bg.wasm` is `4e9890fd2df60072f9db06a33e4030221249c1b3687b722b2388c21f09e97551`. The serialized world, handles, committed definitions, contacts and character motion share a bounded Arena image. Requests queued for a later step live in a separate resizable Arena resource.

Changing the solver, image format, image capacity or collision catalog changes the World layout. Keep a recording with its original build. For a new simulation version, migrate game-owned progression and spawn a new scene. Recover a failed solve from a valid checkpoint. Replace the runtime generation if the native module traps. Use `physics.stats()` to distinguish used image bytes, reserved capacity and shared WASM linear memory.

### Fixed cover and prediction

The [static motor](../../features/physics3d/README.md#predicting-a-motor-against-fixed-cover) uses Rapier's kinematic controller for sweeps, sliding, slope limits and steps. The installed 0.21.0 binding takes a collider handle and the broad and narrow phases. A separate controller on the live World would still need to move a live collider to replay a checkpoint.

An early comparison at a ramp edge found that a moving leaf in Rapier's spatial index changed the order of simultaneous floor and wall hits. Eligible authoritative motors now share a fixed index per collision mask. Each predictor owns an independent index built from the same committed solids in full collider ID order. Both add the capsule after indexing and refit its pose directly before querying. Every advance reuses the same controller and ground probe. The App still solves the complete scene and publishes contacts once per subdivision.

The v3 image preserves committed controller settings, jump levels, selected capsule height, support normal and first contact across restores, including snapshots taken with pending edits. Each motor profile adds 108 bytes plus a four-byte presence flag per controller. Derived indexes and predictor handles live only in the device scope.

Run `bun examples/frostline/scripts/staticMotor.ts` to capture a real twelve-input dash into cover at 60 Hz. The fixture checks 300 warm-up corrections, times 2,000 corrections against the authoritative endpoint, and restores and rebinds 120 times. It reports process peak memory, JavaScript heap after full collections, shared WASM bytes and persistent native allocations. Time only on an idle qualification host.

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

CI checks the 100-cube history budget and runs the restore and disposal fixture. The benchmark reports active pairs, awake bodies, memory use and timings. Compare timings on an idle host. Keep the 100-cube correction below 4 ms p50 and 8 ms p95 with a history of at most 64,000,000 bytes on this fixture. Two interleaved Apps held 28 persistent native allocations and 20 WASM pages after 4,000, 8,000 and 12,000 restores. Disposal returned the count to zero.

A 128 × 128 grid of triangles needed 3,249,900 image bytes. The default 1 MiB rejected it before publication. `rapierPhysics3d({ imageBytes: 4 * 1024 * 1024 })` produced a 3,273,652-byte World. The same samples as a heightfield needed 85,828 image bytes and a 109,580-byte World.

The joint fixture verifies less than 5 mm of vertical anchor drift under gravity and less than 5 mm of excess travel at a 0.2 m slider limit. The CCD fixture launches a sphere of radius 0.05 m at 220 m/s against a 0.04 m dynamic box. With CCD enabled the projectile stays on the incident side during the first step and reports an impact. Without CCD it passes through.
