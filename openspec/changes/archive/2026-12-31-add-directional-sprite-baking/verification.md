# Directional sprite verification

## Sampling and publication

The existing CLI project fixture used its owl action, an overridden head and two asymmetric socket attachments. All 144 single-frame requests matched the complete eight-direction set. The 60 Hz animation player ran the generated 18-image clip for 73 steps. It showed two steps per image, including both wraps, with the normalized pivot on every step.

The integration suite exercised live MCP edits, a stale cursor, session and saved CLI previews, publication, retry, an interrupted request and the write guard. During the shorter replacement every concurrent scan saw either 19 or 5 logical assets, including one clip. The unrelated file survived. Previewing a changed attachment rejected the older publication.

The editor harness opened the spatial fixture at 1440 × 900 and 960 × 700 in compact light and roomy dark modes. Each run published 144 frames, reloaded the accepted image at 45° and 2× zoom, returned keyboard focus from help, selected the peak at sample 9 (0.3 s), keyed the socket joint, undid it at the same time and closed to the scene. A DOM check found zero visible horizontal overflows in those four layouts. The contact on the owl is an inspection fixture, unrelated to an animal's gait.

Republishing an unchanged 144-frame set at 45° preserved the image at 2× zoom and playback advanced in both densities. Reducing the sample count from 18 to 7 clamped an interval ending at 9 to sample 6. In a live editor with an unsaved scene, publishing at 0° and then 90° refreshed the same texture path with different PNG bytes while keeping the edit pending.

The CLI and MCP fixture measured 1 m tangential drift and suggested 4 m travel at 0°, 45°, 90° and 180°. The front camera projected zero horizontal drift at 90°. The test also covers a rotated support and a non-zero pivot. The draw-list test recovered identical logical anchors and trim rectangles from batched and mesh-backed sprite materials.

## Presented motion

A Web development run loaded the accepted sprite in the existing blank fixture. A Pixi capture of the stationary player returned 34 observations over frames 2–35. The first frame showed entity 65537 at step 10. The trace and the generation digest matched. Both movement peaks were zero. The head socket projected to (320, 166.78) through the submitted camera. The trim test read the submitted anchor (32, 24), trim (10, 14, 20, 12) and translation (50, 60) from SpriteSync. The fault cases cover a one-pixel atlas shift, an intervening held image and a missing camera.

The existing Rapier stride fixture ran with and without a second layer. Each run walked, rode a moving platform, stopped, paused, resumed against a wall, turned and restored the checkpoint. Sampling the live socket and platform at 30, 60 and 120 Hz produced 7, 15 and 30 observations over 15 simulated steps including the restored segment. All step hashes, body positions and achieved displacements matched the run with inspection disabled. The proposed 0.3 m displacement yielded about 0.04 m at the wall. This schedule check projects the measured 3D transforms onto the horizontal plane for the replay comparator. The submitted 2D sprite trace above was captured separately.

## Delivery measurements

The Web, WeChat and Douyin builds used the same 18-sample action, eight headings, a 256 px atlas cap, 2 px padding and 1 px extrusion. The atlas includes the template player image. Reconstructing each Pixi texture from its page, frame, trim and original size recovered every RGBA byte for 864 images across the six builds. The red weapon tip and green shield stayed distinct from both backgrounds at sample 7 across the eight headings. Side views foreshorten the weapon. The smaller image preserves the tip with less detail along the wing.

| Canvas    | Pages | Decoded RGBA bytes | Web build bytes | WeChat build bytes | Douyin build bytes |
| --------- | ----: | -----------------: | --------------: | -----------------: | -----------------: |
| 128 × 96  |     7 |          1,610,600 |       1,691,516 |          1,659,957 |          1,658,895 |
| 224 × 168 |    22 |          4,669,284 |       1,712,839 |          1,681,145 |          1,680,083 |

- 128 × 96 pages in pixels include 256 × 256 (3), 256 × 255, 256 × 254, 255 × 256 and 83 × 126.
- 224 × 168 pages in pixels include 256 × 217 (7), 254 × 217 (4), 255 × 217 (2), 256 × 215 (2), 229 × 217, 228 × 215, 251 × 217, 239 × 217, 180 × 144, 255 × 216 and 237 × 216.

| Canvas    | Host             | Startup ms | Memory bytes |
| --------- | ---------------- | ---------: | -----------: |
| 128 × 96  | Chrome           |    1,127.8 |   11,497,650 |
| 224 × 168 | Chrome           |      823.9 |   11,492,239 |
| 128 × 96  | WeChat test host |       80.4 |   68,894,720 |
| 224 × 168 | WeChat test host |       80.5 |   67,993,600 |
| 128 × 96  | Douyin test host |       87.1 |   67,665,920 |
| 224 × 168 | Douyin test host |       79.2 |   67,633,152 |

These are single local observations. Chrome runs the packaged Web build at 640 × 360 through removal of the loading overlay. Its memory column is the largest JS heap sample collected during startup. The repository mini-game VM harness uses the built game.js, local PNG dimensions and simulated host and GL calls. It measures the first screen draw and peak process RSS through 25 further frames. Each run requested the starting atlas page. Device startup, resident GPU memory and hardware performance remain unmeasured.

## Eggsplode integration

A disposable project copy used Bounce with four half-open samples at 15 fps, front view, a 256 px square and 33.28 px padding. Rounding the original 13% margin to 33 px changed the output. Applying the game's existing ink and resize operations directly to the four generated PNGs produced the same bytes in every decoded RGBA channel as the four current 128 px images. This covers the hinge, pivot, outline and lid timing. The Web build produced 357 files (29,874,228 bytes).

The game's actor and squash suites passed 17 tests. A headless recording of the existing actor captured 119 samples of hopping, release, movement and dash and reproduced the same placements on replay. The maximum stride offset was 8.37334 px. The resting and dash offsets were both zero. The shadow stayed at the collision center.

The Eggsplode offline bake now uses the same `motion.bake` tool as Animate, CLI and MCP. It stages one voxel model and its action in a disposable project and applies the ink pass to the four PNGs in the verified generation. Running the script reproduced all four tracked PNG files byte for byte. The existing artwork serves as the reference under the acceptance waiver. There was no separate artist sign-off.

## Blind fault attribution

An independent agent inspected five anonymous cases without the answer key. Each case used a measured Pixi camera transform with controlled observations. The agent recorded the first diagnosis before editing a copy, ran the CLI preview and MCP publication and comparison, and checked the public CLI report against the MCP result. Times are elapsed seconds from opening each case. They include the agent's tool calls.

| Case | First diagnosis                                                    | Correction                         | Initial seconds | Through verification |
| ---- | ------------------------------------------------------------------ | ---------------------------------- | --------------: | -------------------: |
| 01   | Sample 7 translated the body 1.5 m too far, affecting events 14–15 | Restore the single translation key |          12.723 |               54.354 |
| 02   | The contact drifted 10.1104 px over the cycle                      | Restore 14.25 m of travel          |           8.192 |               20.140 |
| 03   | Packed and presented origins shifted one pixel at events 10–11     | Remove both extra X offsets        |          15.116 |               23.970 |
| 04   | Within tolerance                                                   | Recheck without an edit            |           8.285 |               12.304 |
| 05   | Event 13 advanced while holding image 6                            | Align its phase to 6/18            |           9.824 |               13.909 |

All four diagnoses matched the withheld fault locations. The clean control had no false positive. Across 100 verified display events, maximum screen drift was below 0.000001 px and reconstruction error was zero. The five runs took 124.677 seconds in total.
