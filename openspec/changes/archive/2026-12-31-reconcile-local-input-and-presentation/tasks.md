# Tasks

## 1. Preview and commit one input

- [x] 1.1 Expose the typed, non-consuming seat preview and reuse the routed sampler and recognizers. Test repeated reads of a quick tap, wheel count, trigger, stick, release and captured gesture. Compare history, edges and v4 and v5 bytes against runs without preview.
- [x] 1.2 Latch eligibility and the last presented view per pending action. Exercise a failed draw after tick 83.5, a later successful draw, a zero-step frame and a slow frame with multiple steps. Verify tick 83 and fraction 128 survive and fresh edges never enter older steps.
- [x] 1.3 Normalize once and submit through the shared predicted client. Verify predicted and transmitted intents match, ordinary steps can share a batch and an edge leaves in the committing frame. Exercise pause, cancellation, disconnect, seek and release-to-rearm.
- [x] 1.4 Document preview lifetime, fixed sampling and the independent network layout. Run the existing planar, spatial, seat, replay and gamepad examples to verify the ordinary recording path.

## 2. Reconcile and discipline time

- [x] 2.1 Implement the 64-entry per-controller history and newest-checkpoint selection. Test overlapping deltas, unchanged ACK with newer damage or death, substituted commands and generation changes. Verify all events survive and one local correction runs.
- [x] 2.2 Replay only the silent model suffix. Compare 12, 16, 17, 32 and 33 inputs, a gap and three stalled frames, including new inputs during staging. Verify the eight-step staged budget, atomic publication, explicit reset and absence of duplicate sends or world side effects.
- [x] 2.3 Pair timing echoes and implement the filtered clock and queue controller. Inject wrapping, invalid echoes, clock skew of ±1,000 ppm, stale feedback, a long suspension and burst arrivals. Check the 0.5 ms slew cap, one-to-two-step target and 1% and 3% limits.
- [x] 2.4 Drive the initial linear remote sampler and publish its actual displayed time. Check 30 and 20 Hz snapshot intervals, jitter changes, monotonic playback, no double downlink deduction and recalibration after a connection switch.

## 3. Merge presentation and qualify

- [x] 3.1 Integrate `SmoothCorrection3D` into one display sample. Test two corrections 20 ms apart, small angular changes, both half-lives, cover clipping, the 1.5 m threshold, teleport, death, rebind and restore. Compare camera, attachments, listener and HUD positions and unmodified gameplay hashes.
- [x] 3.2 Merge preview tokens with originating action keys and event sequences. Exercise first press, automatic fire, multiple pellets, delayed release, rejection, missed and stale cues, three-second expiry, 256-key pressure and repeated baseline recovery. Verify one outcome per action and no double playback.
- [x] 3.3 Exercise controls, visuals, audio and local actor selection through a predicted room fixture. Run 30 and 120 Hz peers through the normal room entry at 20–120 ms RTT. Measure ≥99% first-frame feedback, p95 added latency ≤2 ms, correction p95 ≤3 cm and p99 ≤10 cm on lossless runs.
- [x] 3.4 Repeat with 50 and 100 ms RTT, jitter, interruption and foreground return on Web, WeChat and Douyin. Measure median steady queue depth of one to two and substitution below 0.5%. At 1% injected loss and 20 ms extra jitter per direction, verify p95 displacement correction ≤10 cm, remote freeze time below 3% and substitution below 5%. Record replay duration and all stalls. Run `bun run check`, `bun run test` and `openspec validate --all --strict --no-interactive`.

## Verification evidence

The owner accepted final qualification on the browser and platform-adapter evidence below. Physical mobile networks remain unmeasured.

- The focused input, replay and game runs covered Cloudstep, Reefguard, Reedport and Linked Rooms. The later network, room and adapter run passed 506 tests. The v4 and v5 seat tests compare the bytes and history after repeated previews. A failed draw following tick 83.5 still commits the original fraction, 128/256, after two older steps.
- The prediction tests cover overlapping private checkpoints, same-ACK death, substitutions, gaps, 12/16/17/32/33-command suffixes, generation changes and three stalled rebases. Timing tests exercise wrap, stale and duplicate echoes, skew, bursts, and 20 and 30 Hz snapshot rates. Cue tests cover automatic fire, delayed release, rejection, missed feedback, pressure, expiry and event watermarks across recovery.
- A displayed root, child, camera, audio listener and two HUD projections agreed after corrections, a jump, a World restore and a new binding. An in-place clip received the original position. A separate Rapier test swept the correction against a fixed wall at X = 0.25 m. Retaining 1 mm clearance and the tangential displacement yielded (0.1245, 0.2, 0.1) m after one 25 ms half-life. The World snapshot and hash were identical before and after sampling.

A same-tick replacement at first sight, after a jump or after a timeline cut did not move the actor. Previously it advanced a 3 m/s actor by 15 cm without a second observation. Switching control replaced both the old public entity and the private placeholder, with the host kind, spawn notification and sparse value restored. Restoring a World between baseline installation and control start invalidated the old start and acquired a new control generation.

### Ticketed room

The headless fixture issued two tickets through the room manager. Both clients used local input seat zero. Seats 1 and 2 controlled actors 2 and 3. Each 30-second trial used a 60 Hz host with a controlled clock, 30 Hz snapshots and 30/120 Hz displays. The same taps went to an offline App. The elapsed interval started immediately before the receiving frame and ended at its successful presentation callback. The order of the two Apps alternated each frame. The numbers below include CPU processing through headless presentation. Physical display scanout and hardware input latency were outside the measurement.

|    RTT | First-frame taps at 30 / 120 Hz | Added p95 ms at 30 / 120 Hz | Median queue at 30 / 120 Hz | Longest replay in steps |
| -----: | ------------------------------: | --------------------------: | --------------------------: | ----------------------: |
|  20 ms |                       116 / 462 |             0.0414 / 0.0337 |                       2 / 2 |                       5 |
|  50 ms |                       116 / 462 |             0.0281 / 0.0199 |                       1 / 2 |                       7 |
| 100 ms |                       116 / 462 |             0.0118 / 0.0097 |                       1 / 2 |                      11 |
| 120 ms |                       116 / 462 |             0.0128 / 0.0095 |                       1 / 2 |                      14 |

Each of 2,312 taps produced one provisional cue and one acceptance. All 13,432 measured command slots were filled. The centimetre-based model had zero error at the acknowledged sequence. Frames containing replay stayed within the display period.

### Loss and suspension

Ordered delivery introduced 1% loss with retransmission and up to 20 ms of independent extra delay in each direction. The network regression counted all 300 and 1,200 display frames after two warm-up seconds, including missing samples and control resets. At 50 ms RTT, 1 / 3 frames froze and 25 of 1,127 commands were substituted. At 100 ms, 0 / 10 frames froze and 23 of 1,080 commands were substituted. The position correction p95 was zero and the largest correction was 6 cm.

A second fixture used Chrome with the Web platform and isolated VM contexts with the WeChat and Douyin platform adapters. The VM supplied the documented host callbacks and the build's UTF-8 prelude. The Web case resized a media-query viewport to suspend and resume. All three used headless rendering and an in-memory ordered transport. The host closed both connections on hide, advanced the room for 80 intervals of 1/120 s with no client steps, then reconnected each seat on show. Each first new tap was accepted exactly once. The explicit suspension was timed separately from the ten-second network window.

| RTT and loss | Substitutions at 30 / 120 Hz | Frozen frames at 30 / 120 Hz | Restore ms at 30 / 120 Hz |
| ------------ | ---------------------------- | ---------------------------- | ------------------------- |
| 50 ms, zero  | 0/600, 0/600                 | 0/300, 0/1,200               | 200 / 175                 |
| 100 ms, zero | 0/600, 0/600                 | 0/300, 0/1,200               | 367 / 350                 |
| 50 ms, 1%    | 3/587, 11/589                | 0/300, 0/1,200               | 300 / 250                 |
| 100 ms, 1%   | 6/564, 18/512                | 0/300, 22/1,200              | 433 / 450                 |

All hosts had median input depths of one or two, p95 correction of zero and a worst individual correction of 12 cm. Each recorded 2,213 replay samples. The highest case p95 from frame entry through reconciliation, including receipt and decoding, was 0.100 ms in Chrome, 0.046 ms in the WeChat VM and 0.034 ms in the Douyin VM. The longest respective intervals were 0.200, 0.098 and 6.656 ms. No final run exceeded its frame period. An earlier Douyin VM pass recorded one 10.640 ms frame at 120 Hz (frame 589, 50 ms RTT with loss). The tests did not exercise physical phones or live mobile networks.
