# Design

## Context

The animation package already compiles curves, markers, cues and subclips. Its timeline player supports real-time traversal and silent seeks, while simulation checkpoints restore an integer step. The current camera adapter handles a 2D camera or a property bag. A scene can expose multiple actors, a presentation camera and a mixer even when its gameplay state is fully headless.

## Goals and non-goals

Use one validated document and one clock across play, editing and capture. Keep gameplay consequences, spatial bindings, authored paths and dialogue keys in each game. Preserve ordinary declarative timelines and existing camera transitions. Rigging, the renderer and the mix graph retain ownership of their respective work.

## Decisions

### Asset and clock

- Extend the existing timeline with an optional spatial section. Its step rate, launch target and ordered cuts distinguish a finite sequence from a general timeline. Use existing target tracks, marker and cue arrays and subclips. Index immutable curves, cuts, events and bounded intervals once per loaded version. Reuse the timeline compiler's time mapping and stable ordering. A fixed step requests its own events and a display sample reads state without advancing an independent playhead.
- Register the data kind through the animation authoring entry and compile the asset with the other animation files. The animation library owns the loaded version per App through its existing scoped asset bindings. The build includes the effective data in its recording identity. A static module import would share stale bytes between the edit and play Apps.
- Snapshot only the game cursor and consequences in the simulation World. Resolve subject positions in the declared coordinate system at the requested step. Sample a named camera path in metres, then resolve its tracking offset. Convert focal length to a vertical angle using sensor height. The existing camera and render settings receive one pose and lens per frame. A missing binding or invalid sampled lens identifies the file, camera and step.
- Runtime sampling stays portable to Web, WeChat and Douyin Mini Games and native hosts. Only authoring, playback wiring and I/O use Effect. Use the existing timeline curve compiler for deterministic interpolation. A second playback scheduler would duplicate seek and event ownership and still require mapping between its clock, the World and the project's asset handles.
- Traverse nested event windows in the source clock. Decimal addition and multiplication preserve authored offsets, speeds and loop boundaries. Compare event times by cross multiplication to keep ties in declaration order. Convert elapsed time, fixed steps and loop lengths through the same clock. A continued fraction recovers the frame count and rate only when dividing them returns the exact input number. Compare the elapsed time with the full loop boundary before taking the remainder, so stepping, advancing in batches and scrubbing sample the same frame. Use a private `big.js` constructor for event scheduling. It works on ES2018 mini-game hosts and keeps exact decimal arithmetic independent of application settings. Pose and camera sampling continue to use numeric curves.

### Editor

- Extend the existing virtualized Timeline with labelled spans and decoded peaks. Its time-to-pixel transform, selection, gestures and keyboard navigation remain authoritative. The React Timeline Editor package would introduce a second time engine and virtualization model. WaveSurfer starts from a DOM media player. The editor already decodes PCM and draws into a shared canvas, so it can use the same peak calculation across the asset browser and timeline.
- Author integer ticks with numeric keyframes, actions and cues. Convert to seconds at the timeline boundary. The animation data kind validates the entire proposed edit and the editor submits one conditional transaction. Discard a draft if the accepted version changes.
- Capture the session once per scene input version, start the game with sandbox storage and suspended input, then draw presentation frames at committed ticks. Reuse replay checkpoints for seeks and invalidate simulation history when an edit changes its inputs. Report unavailable observations and read solved contacts from the rendered pose.
- The editor requests a movie at the revision it reviewed and owns the lifetime of the progress stream. Media encoding belongs to the exporter.

### Fixed-step movie export

- `@takten/build/play` owns capture. Both callers freeze one build input, resolve the validated sequence and launch the declared scene with the ordinary game configuration. The controlled WebView uses memory storage, the manual clock, the game renderer and the existing checked picture operation. Real play steps produce the camera, caption, effects and sound. The recorder retains replay inputs and hashes. Cold preparation and readback may repaint at zero elapsed time.
- `@takten/audio-webaudio` owns offline rendering of the same voice, bus, effect and layered music graph. An App-scoped offline target advances to the Web Audio render quantum immediately before each fixed step. Scheduling uses the exact step time. It waits for decodes and compensates the master compressor's 6 ms lookahead. A silent trace lacks samples and natural voice completion. Browser screen recording advances with host time and device unlock.
- `@takten/build` streams checked pictures to local FFmpeg with backpressure, then muxes stereo PCM into the staged MP4. FFmpeg supplies the encoder and ffprobe checks actual output. Browser WebCodecs toolkits rely on available device codecs. The local encoder exposes constant quality, software H.264 and explicit color and timing controls. No codec or project-specific capture script ships in games.
- `@takten/cli` selects disk or session. `@takten/editor` requires the accepted revision, authenticated origin and a project-owned output path. Effect scopes own the staged project, WebView, subprocesses and media. Publication refuses to overwrite an existing file. A failed or interrupted export releases staging and leaves project inputs intact.
- Long takes retain a stereo offline buffer and one picture in flight. Reject oversized jobs before playback. A partial last video interval holds its last picture and aligns the soundtrack to the encoded duration. Keep game-specific checks, including authorized dialogue and motion beats, in the project.

## Risks and mitigations

- Long seeks can starve input. Bound work per animation frame and coalesce requests.
- Source replacement can invalidate audio or scene data. Cancel stale loading work, release its scope and prepare from the replacement.
- Compressed audio can shift its audible onset. Work from decoded samples and apply clip-in and playback rate on the same time scale.
- Interpolated optics can exceed valid limits between valid keys. Validate authored bounds and reject invalid sampled lenses before applying them.
- Moving a simulation key can invalidate later snapshots. Rebuild from a valid checkpoint when the accepted inputs change.

## Migration

Migrate a ten-shot opening in its owning project. Preserve internal cuts, placement transforms, authored vehicle and light motion, contact timing and combat effects. Remove branch-based camera and cue schedules. Compare every opening step, restore during the encounter, skip before and after impact, then verify return to normal gameplay. Keep project assets and finished media local to that project.
