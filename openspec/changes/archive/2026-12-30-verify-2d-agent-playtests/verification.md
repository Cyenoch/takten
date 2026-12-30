# Landing Room verification

The [fixture](../../../../examples/landing-room/README.md) defines the request, control domain, starting positions, repair cycle and trial budget. Run from the repository root on a stable engine tree. The source guard also covers edits to the engine during a run.

```sh
bun packages/tools/cli/src/main.ts playtest examples/landing-room --source disk --json > /tmp/landing-room.json
bun test packages/tools/cli/tests/playtest.test.ts
```

## Captured run

Seed 7 used 376 of 512 steps. The four attempts consumed 286 steps. Four controls removed one jump press each and consumed another 90 steps (4, 61, 4, 21). Each began at hash `8e1b62c8`. All eight recordings also passed separate `takten replay` invocations with the receipt's revision. In every Web capture, the frontmost part under the projected centre belonged to the expected entity and the sampled colour matched. This check covered the target and all three patrolling enemies.

| Target        | Jump steps | Supported steps          | Checkpoint hash | Steps run |
| ------------- | ---------- | ------------------------ | --------------- | --------: |
| ledge         | 4          | 33–35                    | `4f5d407c`      |        51 |
| lift, wait 20 | 21         | missed                   | `8e62170a`      |        68 |
| lift, wait 60 | 61         | 89–91, y = 127, 128, 129 | `a243bc5e`      |       108 |
| loft          | 4, 21      | 50–52                    | `8d913320`      |        59 |

The integration test compares CLI and MCP observations, edits the loft out of reach, rejects a stale preview and retries with the new revision. After the correction, all three landings passed and the concurrent enemy edit survived. A sensor ledge exhausted the finite list. Removing an enemy or claiming step 2 failed. A missing visible marker, wrong camera, headless-only run or exhausted budget returned incomplete.

Additional negative controls cover an enemy tag without a transform, hidden or stationary enemies, a same-colour impostor in front of a hidden or visible platform, a non-returning lift, an incorrect period, an incomplete lift cycle, a weaker jump and automatic first or second jumps. Both search modes continue from a failed early jump to the later successful attempt. The MCP cancellation test reads a snapshot asset during App disposal before the queued tool listing returns.

## Trial calibration

For each of the 20 listed starting positions, the CLI ran the affected target's entire list in search mode. The 20 distinct revisions produced 27 failed attempts, 1,943 steps, 54 rendered checkpoints and 27 verified replays. Every attempt missed the required three consecutive top contacts. This calibrates the starting conditions only.

## Independent repair trials

Twenty separate Codex sessions used `auto/gpt-6.3-astra` with high reasoning effort, the default service tier and provider sampling defaults. Each session saw its own room, request, source and CLI receipts. The agent chose an integer horizontal coordinate for the designated target. A common runner checked the initial miss, previewed the edit and required that revision for the write. Each of up to three repair cycles allowed 512 simulation steps across all targets, including controls.

| Cases | Target | Initial steps per case | Chosen x | First repair passed |
| ----- | ------ | ---------------------: | -------: | ------------------: |
| 1–7   | ledge  |                     51 |       82 |                 7/7 |
| 8–14  | lift   |                    176 |      241 |                 7/7 |
| 15–20 | loft   |                     59 |      283 |                 6/6 |

All 20 revisions initially failed the stable top contact check. All 20 agents completed on their first edit, with zero retries, incomplete trials or false successes. The 20 corrected runs took 7,520 steps in total (376 each). Across both stages, all 187 replay hashes matched and 214 PNG receipts identified the target and three enemies. Each of the 60 successful landings had three consecutive upward contacts. The early lift route still missed in each room. The later route followed the lift from y=127 to 129. All loft runs jumped on steps 4 and 21.

The guarded writes changed only the requested coordinate after accounting for scene normalization (default camera activation and collider schema version). All trials used the same frozen game code and request. The release candidate also completed the stock room in 376 steps. This benchmark covers the published horizontal repair task. On-device comparison of the recorded inputs remains pending.
