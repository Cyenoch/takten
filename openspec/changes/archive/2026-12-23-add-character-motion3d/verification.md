# Character motion verification

## Sunshift migration

The comparison uses the previous scene and scripts and the motor conversion in isolation, on the same workspace physics packages. Both recordings start at seed 42 with a 1280 × 720 viewport. Each delivery ends with a lit beacon, including all 25 deliveries in stress mode.

| Route        | Previous game hash / event digest | Motor hash / event digest | Ordered transitions | Changed contact payloads |
| ------------ | --------------------------------- | ------------------------- | ------------------: | -----------------------: |
| 432 steps    | 3093429382 / 4100079328           | 2786850042 / 1397726756   |                  15 |                        3 |
| 10,800 steps | 471532233 / 1401207239            | 1298673845 / 725254333    |                 495 |                       99 |

Every event matched by step, type, collider and body pair, sensor flag and subdivision. The short recording differs in contact data at zero-based steps 386, 409 and 414. Moving the vertical accumulator from the game's single-precision field to double-precision motor velocity changes rounding during the jump. The event digest covers floating-point witnesses, normals and impulses. The world hash also includes the new motor storage and the changed Delivery layout. The spectator schema uses `sunshift-motor-v1`. Record new sessions with the matching game build.

The previous stress recording on this workspace already differs from the published historical 1863151004 / 714629650. The table uses a fresh paired run to isolate the migration. Concurrent changes to the example can independently change the integrated build's identity.

## Lampwright

The complete Lampwright suite passed with 16 tests. A strike against a fixed wall spends its displacement with zero gait. A subsequent hit moves the hero away from the wall while controller steering stays zero. Restoring during knockback reproduced the same eight positions, decaying pushes and state hashes.

## Simulation and playback

- Rapier 3D produced 0.25 m of travel and a single push against a compound body at both one and four subdivisions. The tests cover placement, teleport velocity policies, the last grace decision, a buffered jump under a ceiling, clipped carry, a turning support, destruction and rewind.
- The same planar tests ran on Box2D and Rapier. A fresh World restored an airborne checkpoint for all three platform-leave policies. Four subsequent state hashes matched the original World on each backend.
- A 0.1-scale animation child began at a quarter-turn. The extraction tests compare ordered markers, socket poses, support and gait with no display samples, a hidden model and two view samples per step. They exercise physics registration on either side of the animation binding. These checks use the graphics pose and drawable sampling APIs.
- The editor Timeline stepped from a moving lift to a jump, rewound to the lift and stepped forward again. Repeated Animation debug reads left the state hash unchanged and returned the original world-space socket, root, support, gait and carry.

## Isolated host comparison

The 432-step motor recording replayed through the Web replay host and desktop WebView screenshot scenario. Every recorded step matched the headless hash. The desktop scenario also restarted after delivery.

The WeChat and Douyin client bundles ran with the VM host from `packages/tools/build/src/miniGameStart.test.ts`, sharing the WASM constructor realm with the host loader and supplying canvas text metrics. The game used the packaged Rapier WASM with simulated graphics. Both bundles checked every step and ordered event and reported `verified` and `lit`. The host run covers simulation parity. Real client startup, GPU output and device performance remain unverified.

| Step |       Hash | Ordered events | Event digest |
| ---: | ---------: | -------------: | -----------: |
|    1 | 3992689817 |              1 |   2630627303 |
|   26 | 3491665082 |              3 |    290274993 |
|  432 | 2786850042 |             15 |   1397726756 |

## Combined workspace snapshot

A second project snapshot included the patrol, audio, camera and collision changes together. The build-time plugin audit now passes the same compiled navigation maps to `configure` as the runtime. Previously its empty start options stopped configuration before graphics registration.

| Recording    | Final hash | Ordered events | Event digest |
| ------------ | ---------: | -------------: | -----------: |
| 432 steps    | 4101491424 |             18 |   1047573620 |
| 10,800 steps | 3200207122 |            594 |   3489066897 |

The Web replay host and desktop WebView matched the combined 432-step recording. Both simulated mini-game clients verified the same 18 events, with step 1 and 26 hashes of 2669792670 and 579721891. The VM host provided a simulated audio stream for the two sound assets. The Sunshift test suite also joined a spectator during plate contact, then compared later hashes and transitions. These numbers identify the tested snapshot while other feature work was in progress.

## Integrated lifecycle checks

The landing regression removed the support immediately after first contact. A two-step grace window accepted a jump on either of the next two steps and expired on the third. A stopped root-motion clip relinquished planar input. A playing stationary clip retained control. Reattaching the motor delivered only solved feedback steps 1, 2 and 4, including after restoration.

Reattaching a 2D or 3D motor invalidated the previous controller's move and release requests. Restoring the world reproduced the allocation sequence. Removing a navigation agent cancelled a submitted jump, while a subsequent manual owner still drove the character at about 2 m/s. Both planar backends cleared support after a sensor or filter change.

In the final [Sunshift runs](../../../../examples/physics3d/README.md#measured-results), the CLI, Bun server, AOT server and trimmed AOT server verified landscape, portrait, 32-worker patrol and 25 consecutive deliveries. The stress run ended lit at step 10,800 with 594 events and digest 3489066897.
