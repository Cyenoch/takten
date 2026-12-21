# Playtest, Replay & Sandbox Debugger

## Purpose

Playtest runs the project outside the editor process. Replay and diagnostics make a run inspectable and reproducible with the same simulation and input contract.

`@takten/editor` owns the playtest interface, `@takten/replay` owns records and replay, and `@takten/debug` and `@takten/report` own inspection and failure reports.

- Start, stop, pause, single-step, scrub, restart and run headless.
- Inspector, debug drawing, frame and system profiling, render counters, logs and input timelines.
- Recording, snapshot seek, state comparison, failure reports and screenshot diffing.
- Sandbox edits with explicit per-change promotion into the source document.

## Requirements

### Requirement: Game startup and sandbox promotion

Construct playtest with the game entry configuration and session-scoped resources. The system SHALL resolve the state from the same document, seed, assets and plugins used by a regular run and keep changes made during playtest in the sandbox until promoted through authoring commands.

#### Scenario: Game startup and sandbox promotion

- **WHEN** a test will edit during play, promote one change and discard the rest
- **THEN** Verify one undoable content edit. Interrupt a transition before and after world handoff and verify the active view settles with no stale commit or double teardown.

### Requirement: Replay, divergence and screenshot comparison

The system SHALL record resolved input bytes by step and capture seed, compatibility metadata and hash checkpoints. During seek, restore the nearest valid snapshot and replay its suffix. Divergence reporting identifies the first mismatching step and locates differing state where available.

The system SHALL provide seeded input soak runs and preserve the failing recording for reproduction. Compare screenshots with declared pixel tolerances and emit an image highlighting differences.

#### Scenario: Replay, divergence and screenshot comparison

- **WHEN** a test will compare the first playtest frame and initial hash with a regular run
- **THEN** Capture a run, seek backward across a scene transition, and verify the replay suffix reproduces per-step hashes.

### Requirement: Reproducible failure reports

The system SHALL deliver errors with step, manifest identity and recent redacted logs. Export a bounded report for offline reproduction. Development log transport uses bounded buffering, reports dropped records and strips credentials.

#### Scenario: Reproducible failure reports

- **WHEN** a test will reproduce a deliberately failing fixture on another machine from its report
- **THEN** Display the failing step, relevant logs and the differing field. A scripted run that times out returns the current step and diagnostic context.

### Requirement: Read-only profiling and inspection

Profile phases and systems outside gameplay state. Show live component data on demand, including the last entity slot at capacity. Let users jump from spikes and errors to relevant steps and entities. The system SHALL draw collider, navigation and render overlays on request, and release them when disabled.

#### Scenario: Read-only profiling and inspection

- **WHEN** a test will enable profiling and each debug overlay independently
- **THEN** Stepping produces identical hashes with instrumentation enabled or disabled. Observed draw and render-target counts agree with backend calls. A deliberately slow system appears at the correct step.

### Requirement: Overlay and room lifecycle

The system SHALL establish explicit lifecycle states for overlays, room transitions and session ending and reserve exclusive overlays at request time. On interruption, discard pending commits and release resources once. Perform a room handoff as one synchronous state transition with reverse-order cleanup of partial construction.

#### Scenario: Overlay and room lifecycle

- **WHEN** a test will edit during play, promote one change and discard the rest
- **THEN** Verify one undoable content edit. Interrupt a transition before and after world handoff and verify the active view settles with no stale commit or double teardown.

### Requirement: Scripted headless sync tests

The CLI SHALL accept a trusted project-local input script with `run --synctest`. The verifier SHALL invoke its synchronous input callback before every original and replayed step. The script SHALL share the game bundle's resource definitions.

#### Scenario: Verify a scripted simulation

- **GIVEN** a script that changes a game action at a fixed step
- **WHEN** the same project runs a plain sync test and a scripted sync test
- **THEN** the scripted run reaches a different final hash and re-running its steps produces no divergence.

### Requirement: Render audit frame ranges

The render audit SHALL capture a diagnostic for each requested step in a contiguous headless frame range and check budgets against every sample.

#### Scenario: A budget violation within the requested range

- **GIVEN** a project that submits additional draws on one step
- **WHEN** the render audit captures a range containing that step
- **THEN** the report identifies the failing sample and the command exits with a failure status.

### Requirement: First-phase input capture ordering and recorded one-shot commands

The recorder SHALL capture configured input resources during `REPLAY_CAPTURE_PHASE` (`"first"`) after `beforeStep` hooks run and before gameplay systems consume inputs, and SHALL expose `REPLAY_CAPTURE_PHASE`, `REPLAY_CLEAR_PHASE`, and `defineRecordedCommand` so one-shot command resources are cleared in `REPLAY_CLEAR_PHASE` (`"last"`) after capture and before step-end state hashing.

#### Scenario: One-shot recorded command round-trips across record and replay

- **GIVEN** an App with a `defineRecordedCommand` plugin, a system that reads the command in `"update"`, and a recorder
- **WHEN** a one-shot command is written before a step (including step 0 or mid-run), recorded, and replayed on a fresh App with `ReplayPlayer`
- **THEN** the recorder captures the command in `"first"`, the command takes effect once and is cleared to zero in `"last"`, and `ReplayPlayer` reproduces every step hash with zero divergence.

### Requirement: Shared input lists with unregistered resources in minimal Apps

When `strictInputs` is omitted or `false`, `createRecorder` and `ReplayPlayer` SHALL skip `inputs` resources unregistered on the `World`, while keeping full-App recordings identical and rejecting mismatches with `recording.inputs` via `SETUP_MISMATCH`. When `strictInputs` is `true`, missing any resource SHALL throw `RESOURCE_NOT_REGISTERED`.

#### Scenario: Minimal App records and replays using a shared input list

- **GIVEN** a shared `inputs` array containing both a registered input resource and an unregistered command resource
- **WHEN** a minimal App records a session and a fresh minimal App replays it with `ReplayPlayer` using the same shared `inputs` array
- **THEN** recording and playback succeed deterministically for the registered input resource without throwing `RESOURCE_NOT_REGISTERED`, while replaying a full-App recording on the minimal App fails with `LAYOUT_MISMATCH` or `SETUP_MISMATCH` and passing `strictInputs: true` throws `RESOURCE_NOT_REGISTERED`.

### Requirement: Auto-detection of default live-input hooks in ReplayPlayer

When `ReplayOptions.inputHooks` is omitted, `ReplayPlayer` SHALL disable each hook in `DEFAULT_INPUT_HOOKS` (`["input.sample", "scenes.sample"]`) only if that hook is registered on the App (and `reference` if provided). When `inputHooks` is explicitly supplied, `ReplayPlayer` SHALL disable those exact hooks and throw if any named hook is not registered.

#### Scenario: Minimal App without default hooks replays without manual inputHooks and live scene transitions do not corrupt replay

- **GIVEN** a minimal App that registers neither `input.sample` nor `scenes.sample`, and a standard App that registers `input.sample` and `scenes.sample`
- **WHEN** `ReplayPlayer` is constructed without `inputHooks` on each App and advances in non-scrub playback (`step()` / `run()`)
- **THEN** the minimal App constructs and replays cleanly without `inputHooks: []`, the standard App has both `input.sample` and `scenes.sample` disabled so pending live scene transitions cannot overwrite recorded `SceneInput` bytes, and passing an unregistered explicit hook in `inputHooks` throws an error.

### Requirement: Scrubbing a paused run

While the pointer holds the timeline scrubber, the system SHALL pause the run and move the game to the requested step within a per-frame time budget, replaying only from the nearest state kept at or before that step, including states kept while the run was played. Panels that show entities and values SHALL follow once the scrubber rests or is released. A jump that has not arrived SHALL arrive before a single step or a resume is carried out.

#### Scenario: Scrubbing back in a long run

- **WHEN** a run of 600 steps is paused and the scrubber is moved to step 590
- **THEN** fewer than 120 steps are replayed and the state equals the one recorded for step 590

#### Scenario: Stepping right after a jump was requested

- **WHEN** a jump to step 8 is requested and a single step is asked for before the jump arrived
- **THEN** the run is at step 9

### Requirement: The last frame and replay divergence

The system SHALL restore the exact state the run was paused on when the scrubber returns to the last step, whether or not replaying reproduces it. When replaying without edits ends a step in another state than the one recorded, the system SHALL report the first such step for every frame after it, and resuming on such a frame SHALL continue from the last frame without discarding recorded steps. Resuming on a reproduced earlier frame SHALL discard the later steps and say so beforehand.

#### Scenario: Returning to the last frame

- **WHEN** state was changed outside of the steps at step 50, the run is paused at step 80, scrubbed to 30 and back to 80
- **THEN** the state hash equals the one the run was paused on

#### Scenario: Resuming on a diverged frame

- **WHEN** the same run is scrubbed to step 70 and resumed
- **THEN** it continues from step 80 and the timeline still ends at 80

### Requirement: Frames that cannot be drawn while paused

When the game fails to draw a frame while no step is running, the system SHALL report the failure once and keep the scrubber usable. It SHALL NOT treat it as a failed simulation step.

The same failure is reported once until the run resumes, however many frames or entities it comes from.

#### Scenario: A scrubbed frame that the game cannot draw

- **WHEN** the game throws while drawing three consecutive paused frames
- **THEN** one error is reported, the run stays paused, and the scrubber can return to the last step and resume

### Requirement: Leaving a fault with the scrubber

When a step has failed and the pointer drags the scrubber to a step before the failed one, the system SHALL follow the pointer as in any other drag: panels and sandbox restores wait until the scrubber rests or is released. Resuming on a frame that replaying could not reproduce SHALL bring the service sandbox to the step where the run continues. An edit of one step SHALL keep the states kept before that step.

#### Scenario: Dragging back out of a fault

- **WHEN** a step fails and the scrubber is dragged over three earlier steps before it is released
- **THEN** the run is scrubbing during the drag, panels and seek hooks run once on release, and the run is paused

#### Scenario: Editing one step in a long run

- **WHEN** a run of 600 steps is edited at step 400 with step scope and then scrubbed to step 300
- **THEN** fewer than 120 steps are replayed and the state equals the one recorded for step 300

### Requirement: The service sandbox follows a jump before the run goes on

After a jump the system SHALL ask the service sandbox to follow once, whoever asks again for the same place while it still restores, and SHALL NOT run a step or a gameplay frame callback of a resumed run before the sandbox has answered.

#### Scenario: Resuming while the sandbox restores

- **WHEN** a paused run is sent to step 5, resumed, and three frames pass before the sandbox has answered
- **THEN** the run is still at step 5 and no gameplay frame callback has run; after the answer the run advances

### Requirement: A service sandbox that does not follow

When the service sandbox refuses a jump or does not answer it in time, the system SHALL rest the run and say why. It is not a failed step: no part of the timeline is closed. A step, a resume or a jump asks the sandbox again, and only its answer lets the game go on. What the developer tools show of the sandbox SHALL NOT hold the run back.

#### Scenario: The sandbox never answers

- **WHEN** a paused run is sent to step 5 and the sandbox does not answer within its time
- **THEN** the run rests at step 5 with that reason and is not faulted; a step asked for while the sandbox still refuses is not taken; a jump forward goes there; once the sandbox answers, a step is taken and the reason is gone

### Requirement: What the game stores outside of a step

What a game writes to the sandbox storage between two steps is part of what was played and no outcome of a step. The system SHALL keep such a write with the step count it was made at, and a replay that comes to that step count SHALL make it again, also the replay from the beginning after an edit of an initial value. A frame before that step count SHALL NOT hold it.

#### Scenario: Editing an initial value after a save was written

- **WHEN** a game stores its progress between steps 20 and 21, plays on to step 40, is sent to step 30, and an initial value is edited
- **THEN** the storage at step 30 holds the progress, at step 10 it does not, and after resuming it still does

#### Scenario: The edited game writes the same key

- **WHEN** an edit makes a replayed step write a storage key that the earlier run wrote between steps afterwards
- **THEN** the key holds what the replayed step wrote; a key that the replayed steps do not write holds what the earlier run wrote between steps, also where the edited game would not have written it
