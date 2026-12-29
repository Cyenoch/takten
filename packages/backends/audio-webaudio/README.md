# `@takten/audio-webaudio`

Web Audio backend implementing `@takten/audio` contracts for browser targets.

## Entry Points

- `@takten/audio-webaudio` — `webAudio()` backend plugin.
- `@takten/audio-webaudio/testing` — Test helpers for Web Audio backend verification.

`app.get(AudioMixer).outputReady` reports whether the current output can start a one-shot. A game can join an in-progress sound at the current scene time once both the output and the sound asset are ready.

For a movie, controlled play supplies `OfflineAudio` with an `OfflineMix` scoped to one game. The backend schedules voices, effects, loops and music through the same graph on an `OfflineAudioContext`. Rendering pauses before each simulation step while the scene issues commands at the exact step time. The final stereo PCM accounts for the master compressor's lookahead. The exporter records actual source starts, including any scheduled delay.
