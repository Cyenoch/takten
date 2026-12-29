# `@takten/replay`

Records the input of a game and plays it again, comparing the state after every step. It turns "it happened once" into a test, and finds the first step at which two builds differ.

```ts
const recorder = createRecorder({ inputs: [actions.resource], contentHash, codeHash });
const app = yield * buildApp(createApp(options).use(gamePlugin).use(recorder.plugin));
// ... play ...
const bytes = recordingToBytes(recorder.recording());

const player = new ReplayPlayer(freshApp, recordingFromBytes(bytes), {
  inputs: [actions.resource],
  contentHash,
  codeHash,
});
try {
  if (player.run({ stopAtDivergence: true })) console.log(formatDivergence(player));
} finally {
  player.dispose();
}
```

- **A recording is input and hashes.** It needs an App with the same seed, step rate and component layout, and the same scene spawned; a different layout is refused before the first step.
- **`inputs` are all bytes that come from outside:** the actions, one-shot command resources, and `NetSeats` in a network game.
- **Shared `inputs` in minimal test Apps:** by default (`strictInputs: false`), `createRecorder` and `ReplayPlayer` skip resources in `inputs` that are not registered on the App's `World`, allowing minimal test Apps to share a project's `inputs` array without crashing with `RESOURCE_NOT_REGISTERED`. `ReplayPlayer` still enforces that the App's registered inputs match `recording.inputs` (`SETUP_MISMATCH`). Pass `strictInputs: true` to fail immediately if any resource in `inputs` is missing.
- **Input hook auto-detection:** when `ReplayOptions.inputHooks` is omitted, `ReplayPlayer` auto-detects each hook in `DEFAULT_INPUT_HOOKS` (`["input.sample", "scenes.sample"]`) and disables each only if registered, so minimal Apps without `input.sample` or `scenes.sample` do not need `inputHooks: []`. Passing `inputHooks` explicitly disables those exact hook names and throws if any named hook is missing.
- **Returning to live input.** Keep the player while inspecting or seeking, even at the end of a recording. Call `player.dispose()` before handing control back to the game. Overlapping players share suspensions on the App and its reference. The last release restores each sampler's prior state. Dev resume releases its samplers on success, failure and interruption. Include `SceneInput` in `inputs` to record scene changes.
- **Add `replayPlugin` to every App that replays,** before plugins that write to the World. The recorder adds it by itself.

## Input capture & one-shot command ordering (`first` -> `last`)

Each simulation step executes in this order:

1. **Input preparation.** Edits made before `app.step()` belong to the state a snapshot captures. The App prepares the completed tick from that state, then runs `beforeStep` hooks such as `input.sample`. Replay restores any between-step input edits before preparation and supplies the captured input immediately afterward, before enabled hooks read it. Live samplers stay suspended during playback.
2. **`REPLAY_CAPTURE_PHASE` (`"first"`):** `createRecorder` captures all `inputs` bytes in system `replay.captureInput`. Because `recorder.plugin` is normally added after game plugins, game systems in `"first"` run before `replay.captureInput` and **must not** clear or overwrite one-shot command resources.
3. **`"input"` .. `"postUpdate"`:** gameplay systems read input and command resources without clearing them.
4. **`REPLAY_CLEAR_PHASE` (`"last"`):** one-shot command resources are cleared back to zero before `afterStep` computes `world.stateHash()`.

Use `defineRecordedCommand` for one-shot commands so capture and clearing stay in order regardless of plugin registration order:

```ts
const MenuCommand = defineRecordedCommand("MenuCommand"); // 4 bytes (u32 code, 0 = none)
// Include MenuCommand.resource in `inputs`, and mount `MenuCommand.plugin` on the App:
// - `MenuCommand.send(world, 1)` writes the command before a step
// - `MenuCommand.read(world)` reads it in `"update"` (captured in `"first"`, cleared in `"last"`)
```

- **Going back:** `seek(step)` runs again from the start, or from the nearest snapshot with `ReplayCheckpoints`. After changed content, code or input old snapshots are not used.
- **What differs:** with `reference`, a second App that behaves as recorded, the report names the entity, component and field.
- **Restoring while recording** is fine. If the recording went through that state, it continues from there. Any other state is a jump: a loaded game, or the World of the host when a client joins. Then the recording ends with the last step before the jump, a warning names both steps, and a new recording starts with the new state. `recorder.ended()` gives the one before.
- **Long sessions:** `keepSteps: N` keeps the last N to 2N steps, also by starting with a state.
- **Checkpoints:** `ReplayCheckpoints` retains a cursor window, recent states spaced by measured step cost and a compressed archive. The default windows span 16 and 1,800 steps, with an archive interval of 300 steps. `byteLength` measures the snapshot bytes held by one replay, counting shared cursor and recent images once. When recording with `sameBeginning`, pass `recorder.firstStep` as the third argument to `record` to release earlier checkpoints. A live sequence calls `restoreAtOrBefore(app, step)` to restore the world and sandbox of the recording App. It returns the restored step or `null` on a miss. After stepping to the final frame, publish the jump once with `app.notifyTimelineSeek(delta)`. Use `fork()` for an independent attempt that shares existing snapshots, `dropAfter(step)` when replacing a suffix and `clear()` to release the replay's references.
- **Raw recordings:** Binary and JSON files share repeated inputs. A step with changed input bytes between ticks also carries `beforeInput`. JSON uses `true` when those bytes match the sampled input and a hex string when they differ. Binary uses bit 2 of the step flag to reuse the sampled input or bit 3 to append distinct bytes. An absent field or flag leaves the previous tick's bytes in place during preparation. Resource widths and step positions use unsigned 32-bit values. The binary reader checks payload sizes and sparse run ranges before expanding the inputs. Use `recordingFromParsedJson(value)` to validate a raw recording when a host already parsed its JSON.

## Recordings that start with a state

`recording.state` is the World before the first step, `recording.firstStep` its `app.stepIndex`. Positions are always `app.stepIndex`: `steps[i]` is step `firstStep + i`, and `seek` goes from `firstStep` to `player.end`. Nothing else is different for the code that replays.

- The state replaces the spawned scene, so it needs the same layout, and backends that can restore. Changed scenes are not tested by such a replay, and `formatDivergence` says so.
- Only the World is in it. A sound that was playing or a particle effect that was running is missing at the start.
- Size, layout and hash are checked before the World changes. The contents cannot be: a file that somebody built on purpose can make the game fail.
- Cost, measured on an M-series Mac with the World of `examples/lampwright` (4.3 MB): 0.1 ms to take a state, 3 ms to pack it for a recording, to 150 KB. With `keepSteps`, two copies of the World stay in memory, three for a moment. The hash of every step costs more than that: 0.4 ms per step for this World, with or without `keepSteps`, and as much again whenever the World is restored.
- **Step hooks** other than the input's must not write to the World before the first step. The initial state is compared before any hook has run in the replay, so such a write is reported as a divergence before the first step. Use `startup`.
