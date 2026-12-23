# Tasks

## 1. Source and listener selection

- [x] 1.1 Register opt-in 3D sources, oriented listeners and positioned events in the existing audio feature. Verify invalid distances, independent 2D defaults, the half-gain four-metre case, turning, overhead and coincident playback.
- [x] 1.2 Resolve a published canvas or explicit texture sample alongside actor listeners. Test a static camera first, then a moving view, conflicting World IDs, split ties, lost locks and fallback before any listener exists.
- [x] 1.3 Add a frame-local listener pose submission for both dimensions. Confirm replacing the set between two immediate plays affects only the second, clears on frame or timeline changes and preserves explicit planar selection.
- [x] 1.4 Document the event, immediate and following-source entry points. Run each with two and four listeners and verify one voice and the winning viewport pan.

## 2. Voice lifecycle

- [x] 2.1 Share source reconciliation and admission across dimensions. Check cooldowns, coalescing, per-cue and group limits, stealing, virtual reentry and the existing music path under an over-cap burst.
- [x] 2.2 Track logical loop elapsed time and chosen variant independently of physical occupancy. Verify the four-second planar loop returns at three seconds after rate changes and pause, including padding, a delayed decode and a stolen voice.
- [x] 2.3 Resolve lifecycle changes on correction, release, same-tick restore, scrubbing and device replacement. Verify old callbacks cannot stop a replacement, one-shots play once per activation and the app scope releases all resources.
- [x] 2.4 Document virtual versus playing states and recovery. Check the silent trace includes the requested resume offset and matches the gameplay hashes of a rendered replay.

## 3. Acoustic obstruction

- [x] 3.1 Read filtered segments from the selected planar or spatial physics service. Check an intervening sensor, endpoint bodies, zero distance, no first commit, one blocked source on a shared bus and a closed then reopened gate.
- [x] 3.2 Rotate checks within a common frame budget and smooth per-voice gain. With three loops and one ray per frame, log three distinct serviced sources in three frames even under burst traffic.
- [x] 3.3 Invalidate stale evidence and document deferred versus clear readings. Seek at the same tick, switch listeners and replace a source, then verify no prior wall result leaks into a new identity.

## 4. Device and tool integration

- [x] 4.1 Expose effective gain, pan method, playback rate and offset recovery for each output path. Compare Web Audio left and right energy, trim and offset after context replacement using a rendered audio buffer.
- [x] 4.2 Verify mini-game context, split-channel and stream paths through the adapters. Exercise hide, resume, unlock and interruption, then record actual WeChat and Douyin device capability and output evidence separately from simulated results. The project owner accepted the adapter and preview evidence on 2026-12-23 and waived the phone reports for this change.
- [x] 4.3 Exercise native stereo, seek and teardown through the native mixer. Verify a limited path reports restart or gain-only playback while retaining distance and obstruction.
- [x] 4.4 Add read-only source evidence and a scoped editor audition. Inspect blocked, pending and virtual sources at full resolution, close the audition and verify zero residual voices and silent scrubbing. Update the audio capability documentation.

## 5. Playable adoption

- [x] 5.1 Follow the harbor lift and beacon through the gate. Compare playback counts, voice occupancy, positions and gameplay hashes with silent verification across rollback.
- [x] 5.2 Replace Eggsplode's temporary ear entities, manual global-transform writes and listener signature in `src/game/arenaPresentation.ts` with current actor poses. Exercise `src/audio/index.ts` positioned impacts, player elimination, fallback, shared and split play and the existing audio and SFX budget suites.
- [x] 5.3 Build a 2D game without the 3D or physics integrations and check bundle contents. Run `bun run check` and strict OpenSpec validation.
