# Device frame verification, 2026-12-30

See the [capture and pairing instructions](../../../../examples/device-check/README.md#device-frames) and [workload evidence](../2026-12-30-measure-2d-gameplay/verification.md). Physical phone qualification and native desktop editor verification remain open.

## Original device and playback

An Apple M5 Pro running macOS 27.2.1 and Bun 1.5.0 WebKit collected five 600-frame Eggsplode battles after a cold navigation and a warm control. This diagnostic series used project revision `7f9c16ecabe94ce06edf24990c5c8056d9bd774b710d5eaca105b97cb02d9ac5`, code `5d93f81ebb054f58`, seed 1 and WebGL2 high at 1280 × 720, DPR 2. All warm hashes were `fb80523a`. The first captured run was `1974b3c6-64f1-4a9c-8a0a-f7425aadeb56`.

| Frame | Step | Original observation                                                                                                                                                                                                                                     |
| ----: | ---: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|   356 |  339 | 157,572 bytes uploaded. The first 95,232-byte burrow mound texture upload has source ID 172. The worldPixels draw at index 6 names fx/burrow-mound.webp, texture 1831906758, sprite material, pipeline_switch, presentation actor 65801 and view 196634. |
|   587 |  570 | The same sprite resource appears at index 7 on presentation actor 262409. Slot 265 went from generation 1 to generation 4. The earlier frame retains its original identity.                                                                              |
|   663 |  646 | CPU and upload peak. Total CPU 30 ms, render.draw 28 ms, postStage0 26 ms, 32 draws. Six textures account for 355,584 of 507,762 uploaded bytes. The remaining 152,178 bytes are unattributed.                                                           |

The compiled Device Frames component opened this actual trace in WebKit and selected frame 663. The UI fixture used a test editor service and verified the step 646 request, the expected revision and the asset focus request for public/assets/fx/gib-1.webp. All 25 unique resource paths in the recording existed in the source checkout. Chrome independently verified both replay exports (cursors 339 and 646, boundaries 0–930). A different code revision returned SETUP_MISMATCH. The slot reuse test exercised real ECS generations and a separate presentation World. Presentation actors have a recorded identity only.

The browser editor in Chrome opened a separate Eggsplode recording made after editor startup (run `cae88cb2-64a3-4d1f-9fa3-21c135a775f6`, disk revision `6aae04eabcbf3fa1545df4cf39fc2f79823b4967bdee7b3947d98ee03de4e9af`, code `5d93f81ebb054f58`). Presentation slot 265 appeared as actor 65801 at frame 346 and 262409 at frame 577. At frame 653 the original CPU time was 36 ms, including 33 ms in render.draw, and uploads totaled 519,242 bytes. Selecting game actor 65560 paused Play at step 646 of 930. The Inspector showed patch-03 and props/decal-cracks.webp. Local Play showed 0.00 ms while the original row retained 36 ms.

Clicking each of the six upload links and five batch split links on frame 653 selected its exact `public/assets/` path in the Assets panel. The check matched the selected item's full title and `aria-selected` state. A separate recording from before the editor generated its managed project configuration was refused as a different revision.

A forced network misprediction at step 1 changed the confirmed hash at the same step. The earlier row kept its measurements and rejected replay. The correction-only row reported zero new steps, one corrected step and 2 ms each for simulation, CPU and the instrumented marker system. Rewinding from step 4 to step 1 via GameRun ended the active trace with its four original rows. New capture continued in a different epoch. GPU tests exercised delayed, disjoint, wrong-generation and expired results. WebKit reported unsupported GPU timing throughout. Local Play timing appears separately.

## Pairing and limits

A real local WebKit development page connected through the authorized relay. A loopback WebSocket editor peer requested stop and received 12 frames, matching run ID, project revision and a 1,384-character replay. Offline export remained readable. The relay test transferred 600 rows with over 2 MiB of detail, rejected a wrong token and refused reuse after completion. A separate disconnect test retained two original frames after 605 further frames. A throwing platform send preserved the local copy and allowed subsequent frames. Tests also cover oversized UTF-8, dropped ranges, invalid order and revision, replay coverage and duration limits.

## Capture overhead and isolation

Wall times below include the stepped runner. One warm control and a median of five captured Web runs provide a descriptive comparison. Mini-game rows measure a single pair of 120-frame mock-host loops in a compiled developer package. The simulated host excludes physical GPU, network, thermal, audio and display behavior.

| Host and workload      | Frames | Control ms | Capture ms | Hash       |
| ---------------------- | -----: | ---------: | ---------: | ---------- |
| WebKit, Eggsplode      |    600 |    1023.42 |    1352.03 | fb80523a   |
| WebKit, public room    |    600 |     639.83 |     711.39 | fdecea1a   |
| WeChat JS host fixture |    120 |      81.86 |      71.33 | 3533143331 |
| Douyin JS host fixture |    120 |      58.46 |      63.94 | 3533143331 |

Both ordinary Web and mini-game builds were scanned across all output files for engineDevice, takten.frames.v1, /_engine/device-frames, the trace error prefix and replay-size diagnostics. All three had zero matches. Each explicit mini-game developer package contained the controls, protocol and route. Web and both diagnostic builds used the same code hash `538c8c797da4d915` and content `21987f8b57d6d718` for the public sample. Tests additionally compare a disk project and a pinned Web snapshot, compare actual compiled mini-game captures with the Web hash, and reject release staging with diagnostics enabled.

The workspace-only testing entries for Box2D, Pixi and net were subsequently excluded from release discovery. Selective package verification passed publint, contents and manifest checks for all three tarballs. Every staged export resolves. The compressed sizes were 177,298 bytes (Box2D), 933,007 (Pixi) and 228,637 (net). All omit the device testing subpath and cave benchmark files. Box2D retains its original runtime dependency set.
