# Tasks

## 1. Preview and commit one input

- [ ] 1.1 Expose the typed, non-consuming seat preview and reuse the routed sampler and recognizers. Test repeated reads of a quick tap, wheel count, trigger, stick, release and captured gesture. Compare history, edges and v4 and v5 bytes against runs without preview.
- [ ] 1.2 Latch eligibility and the last presented view per pending action. Exercise a failed draw after tick 83.5, a later successful draw, a zero-step frame and a slow frame with multiple steps. Verify tick 83 and fraction 128 survive and fresh edges never enter older steps.
- [ ] 1.3 Normalize once and submit through the shared predicted client. Verify predicted and transmitted intents match, ordinary steps can share a batch and an edge leaves in the committing frame. Exercise pause, cancellation, disconnect, seek and release-to-rearm.
- [ ] 1.4 Document preview lifetime, fixed sampling and the independent network layout. Run the existing planar, spatial, seat, replay and gamepad examples to verify the ordinary recording path.

## 2. Reconcile and discipline time

- [ ] 2.1 Implement the 64-entry per-controller history and newest-checkpoint selection. Test overlapping deltas, unchanged ACK with newer damage or death, substituted commands and generation changes. Verify all events survive and one local correction runs.
- [ ] 2.2 Replay only the silent model suffix. Compare 12, 16, 17, 32 and 33 inputs, a gap and three stalled frames, including new inputs during staging. Verify the eight-step staged budget, atomic publication, explicit reset and absence of duplicate sends or world side effects.
- [ ] 2.3 Pair timing echoes and implement the filtered clock and queue controller. Inject wrapping, invalid echoes, clock skew of ±1,000 ppm, stale feedback, a long suspension and burst arrivals. Check the 0.5 ms slew cap, one-to-two-step target and 1% and 3% limits.
- [ ] 2.4 Drive the initial linear remote sampler and publish its actual displayed time. Check 30 and 20 Hz snapshot intervals, jitter changes, monotonic playback, no double downlink deduction and recalibration after a connection switch.

## 3. Merge presentation and qualify

- [ ] 3.1 Integrate `SmoothCorrection3D` into one display sample. Test two corrections 20 ms apart, small angular changes, both half-lives, cover clipping, the 1.5 m threshold, teleport, death, rebind and restore. Compare camera, attachments, listener and HUD positions and unmodified gameplay hashes.
- [ ] 3.2 Merge preview tokens with originating action keys and event sequences. Exercise first press, automatic fire, multiple pellets, delayed release, rejection, missed and stale cues, three-second expiry, 256-key pressure and repeated baseline recovery. Verify one outcome per action and no double playback.
- [ ] 3.3 Migrate Frostline's controls, visuals, audio and local actor selection. Run 30 and 120 Hz peers through the normal room entry at 20–120 ms RTT. Measure ≥99% first-frame feedback, p95 added latency ≤2 ms, correction p95 ≤3 cm and p99 ≤10 cm on lossless runs.
- [ ] 3.4 Repeat with 50 and 100 ms RTT, jitter, interruption and foreground return on Web, WeChat and Douyin. Measure median steady queue depth of one to two and substitution below 0.5%. At 1% injected loss and 20 ms extra jitter per direction, verify p95 displacement correction ≤10 cm, remote freeze time below 3% and substitution below 5%. Record replay duration and all stalls. Run `bun run check`, `bun run test` and `openspec validate --all --strict --no-interactive`.
