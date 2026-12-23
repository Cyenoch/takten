# Design

## Context

See [the proposal](proposal.md). The existing mixer defaults to 32 voices and has examples for two to four planar listeners. Start with a lift loop, a beacon and two seats, then exceed the configured voice cap while music plays. Use the existing TypeScript 7.1.2, Effect 4.2.0 backend scopes and presentation callbacks. Budget physics checks per presented frame independently of simulation work.

The [audio contract](../../../specs/system-audio-mixing/spec.md#requirement-spatial-events-and-voice-limits) already calls for phase on return. `packages/features/audio/src/plugin.ts:298` tracks physical voices only. In a local 60 Hz silent App, a loop at distance 0 moved to 24 and back with hearing range 10. The observed requests were start at offset 0, stop and start at offset 0. This establishes the missing offset request. Audible device timing requires separate verification.

## Goals / Non-Goals

- Keep one mix per App and one logical playback per positioned source. Work with no renderer, with an independent listener, or with a chosen displayed view. Apply the same lifecycle to 2D and 3D.
- Exclude HRTF, Doppler, volumetric reverb, reflection paths, per-source low-pass filtering, music spatialization and changes to gameplay hearing. A wall initially changes only that voice's gain.

## Decisions

### Keep world coordinates out of devices

| Owner                                  | Responsibility                                                                                                | Evidence and reuse                                                                                                                                                     |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@takten/audio`                        | Dimension-specific positions, simulation events, presentation pose selection, attenuation and voice ownership | `packages/features/audio/src/components.ts:7`, `plugin.ts:67` and `mixer.ts:263`. Share one admission path, variant table, gain and cooldown policy.                   |
| Optional view and physics integrations | Read resolved view basis and line segments in the corresponding dimension                                     | `packages/core/src/app.ts:152`, `packages/render/src/view.ts:42`, `packages/features/physics3d/src/queries.ts:40` and `packages/features/physics2d/src/contract.ts:7`. |
| Platform and backends                  | Device discovery, current capability report, playback and release                                             | `packages/features/audio/src/device.ts:35` and `:94`. Preserve device-owned decoding and scoped recovery.                                                              |
| Editor and playtest                    | Inspect a selected mix result and audition through a scoped voice                                             | Reuse the current mixer diagnostics and stop on session close.                                                                                                         |

Extend the audio package with opt-in `AudioSource3D` and `AudioListener3D` data and explicit 3D event and immediate playback entry points. Retain 2D pixel coordinates, 100/1000 falloff defaults and horizontal pan distance. Set independent 3D defaults of 1 m and 10 m for the first route. Validate finite distances with `0 ≤ min < max` and rigid listener basis at authoring and request boundaries. Avoid extending the hot planar event payload with unused 3D state.

The mixer computes relative position, final pan and gain before device calls. [Web Audio spatialization](https://www.w3.org/TR/webaudio/#Spatialization) provides a listener per context. Multiple seats still require an application policy. [Three r188 PositionalAudio](https://github.com/mrdoob/three.js/blob/r188/src/audio/PositionalAudio.js) would attach audio to a render object, and [Howler spatial audio](https://github.com/goldfire/howler.js/blob/master/src/plugins/howler.spatial.js) brings a parallel playback lifecycle. Existing gain and pan support covers this slice without a new dependency.

### Resolve the listener once per presentation sample

Use the camera frame before ordinary mixing. Sample moving transforms with the displayed interpolation fraction. A camera listener consumes the chosen published view, keyed by World, full camera ID, seat and destination. Follow a held texture only when explicitly selected and its last image sample is available. An actor listener uses its own orientation. Displaying more views creates no extra listeners.

Support replacing the current presentation listener set with copied pose values keyed by dimension and stable seat for the frame. The new set is immediately visible to subsequent `playAt` calls and supersedes any cached located listeners (`mixer.ts:323` and `:591`). Clear it on the next frame start, release or timeline replacement. This lets an arena supply its current positions and viewport centers before playing impacts, even before transform propagation. Keep the existing entity-based listener route for persistent selection.

For each dimension use an explicit pose set first, then eligible presentation listeners, then the game World. Respect locked selection within the chosen World. Before a listener exists use full centered playback. Keep the last known planar lock until released (`audio.test.ts:720`). Losing an explicit 3D listener suspends its loops virtually and drops new positioned one-shots until rebound or released. Losing automatic presentation selection returns to the game. Entity reuse never satisfies an old lock.

For 3D compute distance from the full displacement. Gain is one up to the minimum, zero at or beyond the maximum and linear in between. Pan is the clamped dot product of the normalized displacement with listener-local right. At zero distance use center. Choose the highest unobstructed distance gain, then shortest distance, then stable full identity for automatic selection. Preserve explicit 2D list order for exact ties. For viewport mode reuse `0.55 × localPan + 0.45 × (2 × centerX − 1)` from `spatial.ts:81`. Coincidence centers local pan before applying the selected viewport policy. Select once before occlusion so a closing door cannot move the sound to another ear.

### Meter obstruction outside simulation

Take the segment between the selected listener and source and ignore zero length, sensors and explicitly bound endpoint bodies. Convert normalized direction and length only for 3D. Use existing layer rules in each dimension. A presentation ID is never an implicit exclusion in a different World. The 2D provider reads the propagated physical scene at the end of the step. The 3D provider requires a committed step. Report an unavailable first frame separately from an unobstructed result. Omit the integration when obstruction is disabled.

Charge one segment per test, with a common per-frame cap. Schedule audible continuous candidates oldest first with a stable identity tie. Reserve their turns before admitting transient checks. An immediate one-shot with no remaining allocation uses the unoccluded gain and reports an unmeasured start. Skip out-of-range loops. A deferred continuous source can use its own prior sample until a configured maximum age. Report age and fallback thereafter. Drop cached hits on discontinuity, replacement, restore, provider change and listener switch. Smooth gain using the existing voice glide, leaving other voices and bus filters independent.

### Keep a virtual loop clock

Use a source record keyed by World, full entity, dimension and activation generation. Its state is virtual or playing with a voice handle. A stopped or replaced source removes the record. Preserve the chosen asset, variant scales, bus, effective playback rate and accumulated audible-file position. Resolve variant once at activation. Charge concurrency only on admitted playback. Use the existing mixer clock for elapsed unpaused time and integrate effective rate, including pitch and bus scaling when supported. For a rate ramp integrate the ramp across its interval. Retain elapsed position when duration is pending and reduce modulo the resolved playable span, excluding encoder padding. Stop physical playback when silent, stolen or suspended. Reacquire only through existing voice admission and supply the recovered offset. Recheck activation generation on asynchronous completion or device replacement.

One-shots consume their activation once even when inaudible or refused. Continue using `app.onceEvent`, trim-aware event identity, correction handling, silent scrubbing and bounded single-step audition. Preserve a live loop across correction if the activation still matches. A deliberate timeline seek resets presentation history and rebinds the source from the restored activation and available playback metadata. Device and frame state stay outside hashes. The simulation never consults mix outcomes.

### Qualify the output path

| Target            | Existing path                                                                                                                                                                                                | Required evidence                                                                                                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web               | `packages/backends/audio-webaudio/src/pan.ts:10` chooses a stereo panner or split channels. `effects.ts:359` applies trim and `:412` starts at an offset.                                                    | Measure channel energy and loop phase in an offline context, then recover from a replaced context.                                                                                                                                                   |
| WeChat and Douyin | `packages/platform/src/wechat.ts:93` and `douyin.ts:40` select the host context. `packages/backends/audio-minigame/src/index.ts:159` selects effects or streams. The stream branch at `:330` updates volume. | Probe actual node availability, pan, rate, seek and interruption recovery. Report effective capabilities after each acquisition. [WeChat context entry](https://developers.weixin.qq.com/minigame/dev/api/media/audio/wx.createWebAudioContext.html) |
| Native            | `packages/backends/audio-native/src/index.ts:293` starts a voice and `:322` requests an offset.                                                                                                              | Check seek and stereo after restart through the native mixer.                                                                                                                                                                                        |
| Silent            | `packages/backends/audio-silent/src/index.ts:92` records requested starts and ends one-shots immediately.                                                                                                    | Use for policy traces and offset requests. Use duration-aware fixtures for occupancy and real outputs for acoustic evidence.                                                                                                                         |

Expose effective pan method, rate support, offset recovery and the active device path through the existing capability and diagnostics surface. If offset recovery is unavailable, retain logical phase and report the audible restart. If pan is absent, deliver final gain. Acquire and release host resources in the App scope. A device replacement has one owner for restarting loops, preventing duplicate starts from both mixer and backend.

## Risks / Trade-offs

- Offset support and timely startup differ by host → qualify named device paths separately. Real WeChat, Douyin and native output precision remain **UNVERIFIED**.
- Spatial bursts can monopolize queries → measure deferred counts and age for continuous emitters during a burst. Compare silent and audible recordings with identical gameplay hashes.

## Migration Plan

Enable a lift and beacon with a static camera first. The optional rig supplies the same published view. Adopt the immediate listener update in the downstream 2D arena and remove duplicate ear transforms and selection signatures. Retain existing bus and music tuning. Revert by removing the spatial bindings and matching event registration. Verify using [the checklist](tasks.md).
