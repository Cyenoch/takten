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

Both `limit` and `cooldown` follow the mixer's real-time audio clock (pausing during `paused_idle` / `scrub_resim` and resetting on timeline seeks). Apart from that, at most `maxVoices` sounds play at once (default 32; a backend may allow fewer). A new sound then takes the voice of the lowest `priority` that is not above its own: one-shots before loops, then the oldest. If everything playing is more important, the new sound is not played. A looping `AudioSource2D` that lost its voice or hit `maxConcurrent` comes back when there is room. Music does not count.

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

Several can be active: the volumes multiply, the lowest low-pass counts, and leaving one keeps the others. On a host without a low-pass only the volume changes.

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
