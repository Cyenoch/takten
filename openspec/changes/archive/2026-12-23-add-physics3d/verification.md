# Physics 3D verification

Runs on December 23, 2026 used macOS arm64 and Bun 1.5.0. The [game instructions](../../../../examples/physics3d/README.md) include the route, host versions, replay and build commands, event digests and package sizes. The [backend measurements](../../../../packages/backends/physics3d-rapier/README.md) cover solver identity, memory, restore cost and numerical tolerances.

## Compatibility

For each original game at `b1ce77b5`, run `openPlayHost` and `runHeadless` with seed 42, 150 steps and recording enabled. Compare the layout, initial state, input definitions, all recorded steps including input bytes and hashes, and content identity. Repeat with the updated runtime packages for ECS, core, transforms, scenes, platform, physics, saves, replay and networking. All compared values matched. Changes to engine source produced distinct code identities.

| Original game | Layout     | Initial hash |   Step 150 | Web, WeChat and Douyin |
| ------------- | ---------- | -----------: | ---------: | ---------------------- |
| Lampwright    | `f8625284` |     43996736 | 3131902289 | Box2D only             |
| Spatial       | `4acd2adf` |   1615234066 | 3319291184 | Three, no physics WASM |
| Tether        | `8fda76da` |   2791413624 | 3888834986 | Box2D only             |

The release check compared the target module lists and WASM outputs of the three original projects before and after the build changes. All nine builds excluded the 3D physics packages and binary. The separate model animation change in the shared workspace also registered four new components for Lampwright. That combination changed its layout to `eecc14ad`. Isolating those registrations and their queries restored the baseline. The table describes the physics change in isolation.

## Integration

- `bun run check` passed, including all TypeScript configurations, formatting, lint, generated docs and release metadata.
- A frozen workspace run of `bun run test --timeout 60000 --parallel=5` reported 7,169 passes, 16 skips and one failure in the concurrent model animation work (`modelLayers.test.ts`). The original failing test passed with the synchronized model changes. A subsequent run covering that suite, physics inspection, imported WASM, Sunshift, the editor play tests and reproduction passed all 228 tests.
- Independent reviewers replayed edits to a character after import, same-step replacement, undo and redo, step-zero overrides and an edited checkpoint at the beginning of a trimmed recording. Re-export and playback agreed at every boundary. Changing an expected hash in the trimmed recording identified the exact mismatched step.
- `release:pack` and `release:verify` passed for 63 tarballs in the shared workspace, including the concurrent voxel package. A fresh external install built Sunshift for Web, WeChat and Douyin. It also produced both self-playing clients and verified all 432 steps of the recording, ending at hash `3093429382`.

## Automated client checks

The self-playing WeChat build `da3c44d9311de587` and Douyin build `dd078d9d1a5a77e2` each loaded the shipped physics subpackage in a simulated host. Both verified 432 solver steps, all 15 ordered events and the final lit beacon. The first contact joined lift and roof (entities 65543 and 65548). The final World hash was `3093429382` and the event digest was `4100079328`.

The verifier compares each step's events independently of its World hash. In separate runs on each host, removing one expected event, adding one and changing its kind each produced a failure at step 26. All six checks used in-memory changes to the verification data. The release files stayed intact. The [gameplay suite](../../../../examples/physics3d/src/sunshift.test.ts) also covers a missing event with matching World hashes.

## Mini-game acceptance

On December 23, 2026 the project owner accepted the WeChat and Douyin results for tasks 2.6 and 7.3 and waived the remaining device checks for this change. The runs above used simulated hosts. Physical client launches, iOS WASM instantiation, device replay, client versions and cold and warm startup times remain unmeasured.

To reproduce the [client checks](../../../../examples/physics3d/README.md#mini-game-qualification), configure the project's app IDs and run `bun examples/physics3d/scripts/record.ts --clients`. Capture the OS, client and tool versions, local module path, compression, file size and three checkpoints from `globalThis.sunshiftReport` for each launch. Its elapsed times start at game configuration. Measure the host launch and main package download separately.
