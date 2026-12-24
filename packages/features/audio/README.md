# `@takten/audio`

Sound effects, music and spatial sources, mixed on buses. Game code talks to `AudioMixer`, simulation systems call `emitSound`; a backend makes the sound.

```ts
const app =
  yield *
  buildApp(
    createApp()
      .use(assetsPlugin)
      .use(transformPlugin)
      .use(audioPlugin({ backend: miniGameAudio(), maxVoices: 24 })),
  );

const mixer = app.get(AudioMixer);
await mixer.playMusic("bgm/boss.mp3", { crossfade: 2, loopStart: 4 });
emitSound(world, hit, { at: { x, y }, priority: 1 }); // from a system; a rollback does not repeat it
```

Use `mixer.playAt(hit, { x, y }, { minDistance: 100, maxDistance: 1000 })` from presentation code. It samples the active listeners on the first positioned play of the frame and uses the same attenuation and viewport panning as simulation cues. A sound beyond their hearing range returns `undefined` and takes no voice. With no listener available, the sound plays centered.

A sound that must not outlast something takes a condition; it fades out once that is true:

```ts
emitSound(world, roar, { until: () => !world.isAlive(boss) });
```

It is asked every frame and not sent as an event, so a rollback can neither lose nor repeat the end.

## Listening from actors and views

Planar positions are in pixels. Use `emitSound(world, hit, { at: { x, y } })` in a system, `mixer.playAt(hit, { x, y })` for immediate playback and `AudioSource2D` for a following sound. The default range is 100 to 1,000 pixels. A locked planar listener retains its last position until release.

For metres and oriented listeners, import the optional registration with the components and event helper.

```ts
import {
  AudioListener3D,
  AudioSource3D,
  emitSound3D,
  spatialAudio3D,
} from "@takten/audio/spatial3d";

builder.use(
  audioPlugin({
    backend,
    spatial3D: spatialAudio3D,
    obstruction: { spatial: Physics3D, budget: 4 },
  }),
);
// On entities with Transform3D
world.add(player, AudioListener3D);
world.add(lift, AudioSource3D, { sound: motor, occludedGain: 0.25 });
emitSound3D(world, beacon, { at: { x: 4, y: 0, z: 0 }, minDistance: 2, maxDistance: 6 });
// Between steps
mixer.playAt3D(hit, { x: 4, y: 0, z: 0 });
mixer.listenToViews([{ world: "presentation", camera }]);
```

A listener looks down local −Z. A sound directly above it pans to the center. Attenuation is linear from 1 to 10 metres by default. Distances must be finite with `0 ≤ minDistance < maxDistance`. A view uses its published pose. Add `destination: texture` to select the last drawn texture sample. A lost explicit 3D lock silences positioned playback until rebound or released with `listenToViews(null)` or `listenTo3D(null, "nearest", world)`. Automatic listening prefers presentation entities and falls back to the game World.

Use `mixer.setListenerPoses([{ seat: 0, x, y, panDistance: 600, viewportCenterX: 0.25 }], "viewport-pan")` immediately before impacts. For `setListenerPoses3D`, supply `z` and orthonormal `right`, `up` and `forward` vectors in place of `panDistance`. Each call copies and replaces that dimension's set until the next frame, restore, seek or explicit release with `null`. An empty set mutes positioned sounds. The loudest seat wins, then the nearest, then stable identity. Explicit planar lists preserve caller order on ties. Viewport mode uses 55% local pan and 45% viewport center mapped to stereo. Each cue selects one listener for all its layers.

### Acoustic profiles and layers

Configure a cue by its sound path in `sounds`. An explicit `layers` array replaces the single clip. Play the cue through the ordinary event, mixer or source entry points.

```ts
const sounds = {
  "signal.wav": {
    acoustics: {
      hrtf: true,
      aboveThreshold: 2,
      belowThreshold: 1,
      above: { gain: 0.9, pitch: 1.02, lowpassHz: 8000 },
      below: { highpassHz: 220 },
      airAbsorptionHz: 2400,
    },
    layers: [
      { path: "signal.wav", others: ["alternate.wav"], pitch: [0.98, 1.02] },
      { path: "detail.wav", maxDistance: 5, volume: [0.4, 0.6] },
      { path: "tail.wav", delayMs: 12, elevation: "above", occluded: true },
    ],
  },
} as const;
```

Each start tests the distance interval `[minDistance, maxDistance)`, height band and obstruction together. A layer can select its own `bus`. Cooldown and `maxConcurrent` count cues. Each admitted layer reserves a voice, in declaration order. Stop, fade and `until` act on the whole cue. Web Audio schedules delays on the context clock. Other outputs dispatch on the first playback frame reaching the delay.

`inspectSources()` exposes `location.dy` in world metres, `elevation` (above, level or below), `elevationAngle` and `azimuth` in listener-relative radians, and `relative` with negative Z ahead. Height thresholds default to one metre each. Air absorption interpolates from an open low-pass to the configured frequency over the attenuation range.

Place `AudioZone3D` from `@takten/audio/spatial3d` on a `Transform3D`. Its radius and inner blend width use metres. The stronger of the listener and emitter weights applies the zone once. Higher priorities blend over lower ones. Its `reverbSend` feeds a shared wet return on the voice bus. `lowpassHz` tints the source. Check `voiceFilter`, `voiceSend` and `hrtf` with `mixer.supports`. The silent device traces these controls unless disabled. Native output and mini-game streams retain supported gain, pan and rate controls. Mini-game contexts use the available Web Audio nodes.

### Obstruction and recovery

Pass `obstruction: { planar: Physics2D, spatial: Physics3D, budget: 8, maxAge: 4 }` with the services used by your game. A source with `occludedGain < 1`, `occludedLowpassHz` or an obstruction condition tests the segment to the winning listener. Use `occlusionSmooth` in seconds on a following source for exponential transitions. An `AudioPortal3D` on a hit collider transmits a fraction from zero to one through that surface. Immediate and event options accept `obstruction: { occludedGain, occludedLowpassHz, layers, mask, body }`. Sensors and endpoint bodies are excluded. Bind a presentation endpoint to its game body explicitly with `body`. Zero length and out-of-range segments cost nothing.

`mixer.inspectSources()` returns snapshots. A clear reading means a measured path, blocked gives the collider, uncommitted means physics has yet to step. Deferred readings report age in frames when available and apply the last reading only up to `maxAge`. Continuous sources rotate in order of their last query before bursts. Switching listeners discards the old reading and keeps the source's place in the rotation. A deferred transient starts unoccluded. `mixer.lastObstruction` reports the latest positioned request.

Playing loops occupy a device voice. Virtual loops keep the selected file, pitch and unpaused playback time through lost range, suspension or stealing. A resumed loop uses the playable span after encoder trim, including a late decode. Consumed one-shots wait for the next activation. A timeline seek clears this history. Inspect `mixer.output` for the active path, stereo method, rate support and recovery. Web and mini-game contexts use stereo panning, split channels or gain only. Mini-game streams retain gain at normal speed. Native uses stereo and seek. The silent trace records requested offsets in `from`. A restart-only device begins at zero while the mixer keeps logical position.

The World records activations separately for each entity and dimension, counting attachments within each tick. A fixed step with playback disabled or the sound cleared allows a new start even if both steps fall between draws. Removing and reattaching the component also starts a new activation. If a correction restores the same activation before the next draw, the original loop continues and a consumed one-shot stays consumed, even when other sources changed.

### Inspector and device checks

Select an entity with a following source in the editor during Play. The inspector shows the winning listener, distance and attenuation, obstacle and sample age, final gain and pan, voice state and device path. Pause to audition the current mix. Stop, change selection, seek, resume or close the session to release it. A source outside its hearing range stays silent. Scrubbing suppresses gameplay cues.

`mixer.audition(entity, dimension, world, onEnded)` returns a stop function while waiting for output or playing, and `undefined` for immediate refusal or completion. Stopping during Web Audio resume cancels the pending start. The callback runs when an accepted audition ends, including a failed resume. Each audition leaves gameplay cooldowns, group limits, pitch runs and variant selection intact.

Run [Device Check](../../../examples/device-check/README.md) on each mini-game host. Compare the reported output path and stereo method with the two positioned taps and the path after returning from the background. A stream seeks after the host signals readiness. Audio buffers seek after decoding. The reported recovery method identifies the request supported by the backend. Timing and channel separation depend on the actual output device.

## Limits

Sixty equal hits in one step are not heard as sixty, only as loud and distorted. So each sound starts at most 4 times within 0.05 seconds; one that comes on top makes the last of them louder instead, up to 1.6 times. Pieces of one file (`from`, `duration`) are counted apart, and loops do not count.

To drop rapid repeats cleanly without boosting the active voice, or to cap how many voices of a sound play at once, set `cooldown` (minimum seconds between starts; loops do not count) and `maxConcurrent`:

```ts
audioPlugin({
  backend,
  sounds: {
    "sfx/hit1.mp3": { limit: { count: 3, seconds: 0.08 }, group: "hits" },
    "sfx/crit.mp3": { group: "hits" },
    "sfx/footstep.mp3": { cooldown: 0.12, maxConcurrent: 2 },
    "sfx/tick.mp3": { limit: false },
  },
  groups: { hits: { count: 6 } }, // all hits together, on top of their own limits
});
```

Both `limit` and `cooldown` follow the mixer clock and reset on timeline seeks. The clock advances during gameplay and freezes while a web page or mini game is hidden or a mini game reports an audio interruption. Immediate and following loops share this clock with bus fades.

At most `maxVoices` sounds play at once (default 32, or fewer on a limited backend). A new sound takes the voice of the lowest eligible `priority` up to its own, preferring one-shots over loops and then the oldest voice. If everything playing is more important, the mixer drops the new sound. A looping source that lost its voice or hit `maxConcurrent` comes back when there is room. Music does not count.

## Variations

A sound that is heard often can stand for several files, with a range of pitch and volume:

```ts
audioPlugin({
  backend,
  sounds: {
    "sfx/hit1.mp3": {
      others: ["sfx/hit2.mp3", { path: "sfx/hit3.mp3", weight: 0.5 }],
      pitch: [0.95, 1.05],
      volume: [0.9, 1],
    },
  },
});
```

Game code, scenes and `emitSound` keep using the handle of `sfx/hit1.mp3`. When `others` provides more than one distinct file, the same file never plays twice in a row; a single file (without `others`) still receives `pitch` and `volume` variation. The choice is a hash of the sound and its step, so a replay sounds the same; it never touches `world.rng` or the state hash.

Starts close together can climb in pitch, as pickups in a row do in many games:

```ts
sounds: { "sfx/pickup.mp3": { rise: { within: 0.4, step: 2 ** (1 / 12), steps: 10 }, cooldown: 0.08 } }
mixer.play(pickup, { run: seat }); // one run per player
emitSound(world, pickup, { run: seat }); // the same from a simulation system
```

Each start within `within` seconds of the previous one of its `run` (default 0) plays one `step` higher, up to `steps`; after a longer gap the run starts again. A start dropped by `cooldown`, `maxConcurrent`, or `limit` still climbs, so a burst stays a quick rising run.

### Preparing a pool

Use `yield* app.get(AudioMixer).prepareSounds([handle])` after the host unlocks audio. This pins the requested sound and all its `others` under the caller’s Effect scope. Preparation uses the backend decode limits and starts zero voices. A suspended output reports `blocked`, a silent or stream-only backend reports `capability` and a pool exceeding the decoded budget reports `capacity`. Reacquire after `lease.inspect()` reports invalidation, including after output replacement.

## Equal loudness

`audioPlugin({ backend, levels: sounds })` with `import { sounds } from "@project/sounds"` plays every file at the loudness of the project; `@takten/media/audio` measures them when the project is built. The same option cuts off the silence that mp3 encoders add, on hosts that keep it. All files of one `Music` get the same gain, so layers and sections keep their balance.

- Mini games cannot play streamed music louder than the file, so a gain above 1 is lost there; the build warns.
- The cut is wrong by one mp3 frame (about 25 ms) on a decoder that plays the file's tag as silence. Chrome does not; WeChat and Douyin are not checked.

## Volume

Sliders use `mixer.setLevel(bus, 0.5)`: half way sounds about half as loud. `setVolume` takes a linear gain.

A snapshot changes the sound for a while, on top of what the player chose:

```ts
const paused = mixer.enter({ music: { volume: 0.35, lowpass: 900 } });
paused.leave();
```

When several snapshots are active, their volumes multiply and the lowest low-pass frequency wins. Leaving one keeps the others. On a host without a low-pass only the volume changes.

`mixer.inspectSources()` reports the current gain along the entire bus path. A following loop keeps its voice during a fade to silence and becomes virtual when the gain reaches zero. Reversing a fade starts from the current gain.

## Buses

```ts
const buses = defineBuses({
  steps: { parent: "sfx" },
  speech: {},
  cave: { parent: "sfx", effects: [{ type: "reverb", seconds: 2.5 }] },
});
mixer.setDucking(buses.music, buses.speech, { volume: 0.3 });
mixer.setEffects(buses.cave, [{ type: "reverb", seconds: 4 }], 0.4); // the same kinds in the same order glide
```

Effects: `lowpass`, `highpass`, `delay`, `reverb`, `compressor`, in any order on any bus. Those a host cannot play are left out with a warning; `mixer.supports("reverb")` tells beforehand. Another list of effects starts at once, which may click.

`mixer.setPlaybackRate(buses.sfx, 1, { followTimeScale: true })` lets effects on `sfx` and its children follow `app.time.scale`, including its recovery curve. Set a different positive rate to multiply the voices' pitch and playback speed. Rates multiply along the bus hierarchy and the app time scale applies once per path, with a minimum of 0.125. A pause implemented with `app.time.hold(0)` applies that one-eighth multiplier to following buses. Enable `followTimeScale` only on buses that should slow during that pause. `mixer.setPlaybackRate(buses.sfx, 1)` restores the default. Stream-only mini-game hosts keep ordinary voice playback. Use `mixer.supports("pitch")` when choosing a fallback effect. Scheduled `playMusic` tracks retain their own transport.

## Music in sections

```ts
const battle: Music = {
  bpm: 120,
  sections: {
    calm: { files: { pads: "bgm/calm-pads.mp3", drums: "bgm/calm-drums.mp3" } },
    fight: { files: { pads: "bgm/fight-pads.mp3", drums: "bgm/fight-drums.mp3" } },
    win: { files: "bgm/win.mp3", next: "calm" },
  },
};
await mixer.playMusic(battle, { layers: { drums: 0 } });
mixer.setMusicLayer("drums", 1, 2);
await mixer.setMusicSection("fight"); // on the next bar; also at: "now", "beat", "end"
```

Layers of a section have the same length, and the first beat is at the start of each file.

## Backends

|                         | `audio-webaudio`                         | `audio-minigame`                                                                                       |
| ----------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| For                     | Browsers                                 | WeChat and Douyin                                                                                      |
| Effects                 | Decoded, kept                            | Decoded, kept up to `maxDecodedBytes` (16 MiB); streamed if the host has no usable audio context       |
| Streams open at once    | None                                     | At most `maxStreams` (8): 3 for music, the rest for streamed effects; WeChat says Android plays 10     |
| Memory warning          | Browsers have none                       | With `memoryPlugin` of `@takten/assets`: frees decoded effects that do not play                        |
| Music                   | Decoded, about 22 MB per minute and file | Streamed                                                                                               |
| Loop as a whole         | Without a gap                            | The host's own loop; the gap depends on the host                                                       |
| Custom loop points      | Exact                                    | Approximate: up to a display frame late, plus the host's seek                                          |
| Section changes         | Exact                                    | Approximate: up to 50 ms early, plus what the host takes to start a file                               |
| `musicLayers`           | Yes                                      | No: streams cannot be kept in step, so the first layer plays                                           |
| `musicEffects`          | Yes                                      | No: streams bypass the audio graph. Volume, mute, solo, ducking and the volume of snapshots still work |
| Bus effects on sounds   | Yes                                      | What the host's audio context has nodes for; none for streamed sounds                                  |
| `pan`                   | Yes                                      | With a stereo panner or a channel merger and splitter; none for streamed sounds                        |
| `pitch`                 | Yes                                      | Yes for decoded effects, no for streamed ones                                                          |
| Part of a file (`from`) | Exact                                    | Exact for decoded effects; streamed ones seek first and end up to a display frame late                 |
| Pauses                  | While the page is hidden                 | While the game is hidden or interrupted (call, alarm); resumes when neither holds                      |

`audio-silent` makes no sound and records what it was asked to do, for tests and servers. Its music stands still unless a test sets `musicPosition`.
