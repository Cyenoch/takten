# 2D reference game verification

Measured on December 30, 2026 in the shared macOS checkout with Bun 1.5.0. The [catalog](../../../../examples/README.md) gives the commands and the [integration job](../../../../examples/verify-2d.ts) writes all six recordings and divergence reports. Regenerate recordings when engine layout or content changes. The sample hashes below describe this run.

## Starter

```sh
bun run takten new .scratch/reference-after --template action-2d
bun run takten check .scratch/reference-after
bun test ./.scratch/reference-after/src/main.test.ts
bun run takten run .scratch/reference-after --steps 600 --seed 42
bun run takten run .scratch/reference-after --steps 600 --seed 42 --synctest 8
bun run takten build .scratch/reference-after --target web
bun run takten build .scratch/reference-after --target wechat
bun run takten build .scratch/reference-after --target douyin
```

Before the change the CLI flagged allocating reads at lines 46 and 85 of the generated entry. A fresh project passed with zero errors and warnings, both template tests passed and both runs ended at `001a7ac4`. The three builds produced 2,622,581, 2,592,884 and 2,358,503 bytes respectively.

## Campaigns

The headless samples include recording and hashing after 20 startup steps. The job checks each win and failure against the game state before writing the recording. Both recordings passed CLI replay with the same final hash as live play. Repeating each success route with four steps of correction produced the live result. The controls, retries, network and save checks passed nine tests with 237 assertions.

| Seed 42   | Steps | Win hash | Loss hash | Snapshot bytes | Recorded step P95 | First changed input | Original → edited hash |
| --------- | ----: | -------- | --------- | -------------: | ----------------: | ------------------: | ---------------------- |
| Reefguard |   720 | 41cf5b2c | a8182a2b  |         80,780 |          0.046 ms |                   1 | 85a7ef83 → ddc644b1    |
| Cloudstep |   342 | e49938f4 | 8a078f35  |        201,148 |          0.105 ms |                   0 | 3c962790 → 0787c3cc    |
| Reedport  | 1,250 | 28546934 | 5bbe3403  |        212,892 |          0.336 ms |                  20 | 82312ec2 → bcfec688    |

- Reefguard completed the two-player route with 34 pearls. The network test ran two game instances over a 50 ms memory transport, observed actual prediction rollback and reconnected the client during both a winning and a losing round. The public interactive entry supports two local players. Changing the jet interval from 7 to 4 tightened the stream at step 102.
- Cloudstep lost support before jumping on step 90. Omitting the second jump changed the landing hash at 129. Restoring 121 and replaying the press recovered the original landing. The next jump started at 130 and the deck carried the rider at 238. Changing the lift target from 54 to 70 moved the deck down 48 screen pixels at step 240 at 3× scale.
- Reedport grew the finite navigation grid from 29 to 36 columns and sent 120 agents to the port with the north bridge demolished. The reopened save matched the next 120 hashes and the final 240-crate result. Restart restored 29 columns. At step 470 the settlement held 116 crates and 7 wood. Five rejected bridge orders spaced 30 steps apart left 120 crates at step 620, matching uninterrupted trade. A separate test demolished a crossing and expanded while workers were returning, preserving their destinations. Raising the bridge cost to 24 prevented the scripted port order. The Web UI also saved, reset, loaded and switched languages.

A separate production run used the Eggsplode project on disk and its own scripted input, seed 1, 1,900 steps and correction depth four. It passed with `481805b4`. The two workloads check the same rollback invariant. Reefguard covers two local players and a boss, while Eggsplode exercises the production lobby, descent, weapon loadout and first wave transition. Each has its own inputs, simulation content and expected hash. Only an installation with the production project can repeat the latter check.

```sh
bun run takten run ../eggsplode --steps 1900 --seed 1 --synctest 4 --input-script scripts/runSyncInput.ts --json
```

## Rendering and packages

The visual scripts sampled WebGL2 at 960 × 540 and 390 × 844. The 14 fixed-step images and the post-load language sample matched pixel for pixel across two independent runs at each size. Both copies of the arena victory frame showed 34 pearls at step 720. Cloudstep also passed all five checkpoints at 320 × 768. The tiled sky fills the top of the view and the platform bases disappear into foreground clouds. GPU timings were unavailable. Draw counts are measured and render target bytes are estimates.

| Game      | Draws | Landscape peak target bytes | Portrait peak target bytes | Web bytes | WeChat bytes | Douyin bytes |
| --------- | ----: | --------------------------: | -------------------------: | --------: | -----------: | -----------: |
| Reefguard |     7 |                     425,984 |                  1,490,944 | 2,211,113 |    2,182,361 |    2,181,295 |
| Cloudstep |   6–7 |                     598,016 |                    532,480 | 2,588,090 |    2,556,887 |    2,322,509 |
| Reedport  |   7–8 |                     958,464 |                  2,699,264 | 2,310,041 |    2,280,429 |    2,279,363 |

All nine release builds completed. Each packaged PNG matched its local source bytes. Additional generated assets were the Box2D module for Cloudstep and the compiled Chinese catalog for Reedport. Both mini-game targets warned about missing app IDs. After the network change, Reefguard rebuilt without BigInt literal warnings (2,182,643 bytes on WeChat and 2,181,577 on Douyin). Physical phones, mini-game runtimes, external relay transport and long host soak tests remain outside these measurements.
