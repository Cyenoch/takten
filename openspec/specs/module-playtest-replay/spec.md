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

The recorder SHALL preserve edits to declared inputs between steps and capture sampled bytes in `REPLAY_CAPTURE_PHASE` (`"first"`) after `beforeStep` and before gameplay. Replay SHALL restore edits before preparing the completed tick and supply sampled bytes before enabled step hooks. The package SHALL expose both phase constants and `defineRecordedCommand` to clear one-shot commands in `REPLAY_CLEAR_PHASE` (`"last"`) before hashing.

#### Scenario: One-shot recorded command round-trips across record and replay

- **GIVEN** an App with a `defineRecordedCommand` plugin, a system that reads the command in `"update"`, and a recorder
- **WHEN** a one-shot command is written before a step (including step 0 or mid-run), recorded, and replayed on a fresh App with `ReplayPlayer`
- **THEN** the recorder captures the command in `"first"`, the command takes effect once and is cleared to zero in `"last"`, and `ReplayPlayer` reproduces every step hash with zero divergence.

#### Scenario: A contact reads a recorded input

- **WHEN** a game changes a contact target between steps, in a live input hook or at both times and reads the previous pose's socket in `preUpdate`
- **THEN** binary and JSON playback, seeking and history replay observe the same target during preparation, the same sampled bytes in step hooks and the same socket and step hashes as live play
- **AND** hot reload applies both inputs at the same points even when a layout change requires replay from step zero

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

The system SHALL restore the exact captured paused state when returning to the original last frame. Unedited playback SHALL report the first mismatching step on every affected frame. Playing an earlier frame SHALL preserve all recorded steps. Continuing live from a divergent view SHALL require an explicit return to a captured live tail and service synchronization. Without that tail the system SHALL block live return and takeover from the unverified frame.

#### Scenario: Returning to the last frame

- **WHEN** state was changed outside of the steps at step 50, the run is paused at step 80, scrubbed to 30 and back to 80
- **THEN** the state hash equals the one the run was paused on.

#### Scenario: Resuming on a diverged frame

- **WHEN** the same run is scrubbed to step 70 and the user explicitly chooses to return to live play
- **THEN** the service sandbox follows to 80 before live execution continues, the timeline still ends at 80 at handoff and the earlier mismatch remains available.

#### Scenario: An imported run has no saved live tail

- **WHEN** playback diverges on an imported frame and a user requests live control there
- **THEN** the first mismatch remains visible, the session offers inspection and navigation to trusted states, and neither a fabricated tail nor a writable divergent attempt is created.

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

### Requirement: Shared replay evidence and object lifetimes

The Editor and replay tools SHALL expose a common ordered history of recorded inputs, scene transitions, edits, service observations, faults and mismatches when available. A selected object's history SHALL distinguish lifetimes, report changes within a requested field and step range, and link to an authored source where known. Missing evidence SHALL be distinguishable from a verified absence of changes.

#### Scenario: Follow an entity across a reused slot

- **WHEN** an entity is destroyed and a different entity later occupies its numeric slot
- **THEN** the first history ends at destruction, the second has a separate identity, and a query by ambiguous slot requests a lifetime or step.

#### Scenario: Navigate a recorded incident

- **WHEN** a scene transition, an override and a fault occur at nearby boundaries and an author chooses an event in the Editor
- **THEN** the timeline lands at the available observed or last restored boundary, the event names the requested step and the tool query returns matching ordered events and source links.

### Requirement: Evidence-based divergence localization

A comparison SHALL locate the earliest proven difference in the inspected interval, including expected and actual values where both states are available. Sparse checks SHALL report the last known matching and first known differing boundaries until a denser replay proves an exact step. An investigation SHALL preserve simulation hashes with observation enabled.

#### Scenario: States diverge and later agree

- **WHEN** two instrumented replays first differ at 12 and agree again at 14
- **THEN** inspecting the full range reports 12 and the selected differing field even when the endpoints match.

#### Scenario: Only sparse reference hashes exist

- **WHEN** the reference has a matching hash at 10 and a mismatch at 20 with no intermediate reference states
- **THEN** the result bounds the first observable difference to steps 11 through 20 and marks field attribution unavailable.

### Requirement: Portable reproduction of the selected run

A versioned reproduction SHALL identify the selected original or attempt, launch intent and effective target, parameters, content, code, layout, platform, simulation rate, seed, input layout, retained range, cursor and applicable edits. It SHALL include the evidence required to verify that run or explicitly report missing evidence. Normal startup SHALL remain distinguishable from direct entry into the same layout.

#### Scenario: Reopen a title-screen recording

- **WHEN** a normal Lampwright launch is recorded for 71 steps, paused on 66, exported and opened on matching inputs
- **THEN** the Editor shows the title at 66 with the remaining five steps available, and verification through 71 agrees with the original.
- **AND** repeating the flow with an explicit cellar launch reproduces the room instead.

#### Scenario: Export unsaved content

- **WHEN** a recording refers to a project revision with unpublished edits and only the earlier disk build is available
- **THEN** import identifies the unavailable input revision before playback and can proceed faithfully when equivalent content and code become available under a different session identity.

### Requirement: Reconstruct edits once at their recorded boundaries

Reconstruction SHALL restore a complete starting state, apply initial entity operations and field changes in dependency order, consume recorded inputs and apply between-step sandbox changes and step overrides at their recorded positions. Stable entity references SHALL distinguish lifetimes and nested occurrences. Verification SHALL compare against the exported effective run, including intentionally changed values.

#### Scenario: Reopen a modified run

- **GIVEN** an attempt deletes an entity, adds a parent and child, sets an initial X from 10 to 321 and overrides another field at step 12
- **WHEN** the exported attempt is replayed and seeks to 0, 11, 12 and the last step
- **THEN** the new hierarchy appears once, the deletion persists, X starts at 321, the override first appears at 12 and every verified boundary matches the attempted run.
- **AND** the original recording still reproduces its own values.

#### Scenario: Retain sandbox writes and isolate services

- **WHEN** a game writes between steps 20 and 21 and a later step depends on an external result
- **THEN** the earlier state lacks that write, replay at 20 includes it under the existing sandbox precedence rules, and the recorded result is used without contacting a live service.
- **AND** unavailable required evidence yields an incomplete result at the affected boundary.

#### Scenario: Reject an ambiguous patch

- **WHEN** a patch names a missing or reused entity lifetime, a forbidden field, or a parent cycle
- **THEN** the failure identifies the operation, target and boundary, without applying a partial patch or reporting equality.

### Requirement: Bounded and truthful reproduction files

Export and import SHALL enforce documented byte and decoded resource limits. A shortened recording SHALL identify its retained interval, preserve the cursor and start from a complete matching checkpoint. The system SHALL redact sensitive diagnostics and refuse or label incomplete any artifact whose required state cannot be safely represented.

#### Scenario: Trim a long edited recording

- **WHEN** a small budget requires a recording with edits on both sides of step 40 to start at a retained checkpoint at 40
- **THEN** restoring 40 applies earlier effects exactly once, later edits replay once, and seeking before 40 reports the available bounds.
- **AND** if even the smallest complete representation exceeds the budget the exporter reports the limit and emits no oversized success.

#### Scenario: Read old or damaged input

- **WHEN** a version 1 bundle, an unknown version, a contradictory step count, malformed data or an excessive decoded allocation is supplied
- **THEN** a supported legacy bundle uses its recoverable intent and operations with explicit verification coverage, and invalid or unsupported input fails before activation with a contextual reason.

#### Scenario: Protect diagnostics and simulation evidence

- **WHEN** logs, network records or required state contain protected values
- **THEN** diagnostics omit secrets and local machine paths, and sanitizing required evidence cannot produce a verified result for an altered run.

### Requirement: Transactional import of a reproduction

All Editor import routes SHALL validate and prepare a candidate in isolation, honor the same pending-edit decision as other run replacements and activate only a prepared candidate. Cancellation, preparation failure or a stale completion SHALL preserve the active session. A successful replacement SHALL release the old resources exactly once.

#### Scenario: Import from the command palette during play

- **WHEN** a user imports while a run has pending edits and cancels, the candidate fails, or promotion fails
- **THEN** the prior cursor, original, attempt and pending edits remain usable and candidate resources are released.

#### Scenario: Complete a guarded import

- **WHEN** a user resolves pending edits and accepts a valid candidate
- **THEN** the new run opens paused at its recorded cursor, the old run is released once, and an older asynchronous import cannot replace the new one.

### Requirement: Settle seek intents in input order

Every relative step, including multi-step actions, SHALL use the latest requested absolute position after settlement. A newer absolute request SHALL supersede pending movement toward an older one. A completed jump SHALL publish the actual destination and signed movement from the pre-jump cursor exactly once to the synchronized session. Intermediate restore positions SHALL NOT become the basis of a user action.

#### Scenario: First rewind lands directly on the first step

- **GIVEN** a fresh run at step 10 with a service sandbox
- **WHEN** the first seek goes directly to 0
- **THEN** the synchronized jump reports 0 with delta -10 and a newer epoch, and after acknowledgement one forward step reaches 1.
- **AND** for a retained range beginning at 40 a first jump from 50 to 40 has the same delta and does not require step 0.

#### Scenario: Relative commands arrive during a sliced seek

- **WHEN** a run at 153 is sent to 8 and a backward step arrives before settlement
- **THEN** the final step is 7, and separate runs with a forward step, ten forward or ten backward end at 9, 18 or the lower bound 0 respectively.

#### Scenario: A drag is superseded

- **WHEN** a long restore towards 80 is superseded by a drag to 12 and released
- **THEN** panels and service synchronization settle at 12, the total movement uses the pre-drag cursor, and a delayed completion for 80 cannot publish or advance the session.

### Requirement: Recover service synchronization without reusing stale epochs

A service restore SHALL be scoped to its run and a strictly increasing request epoch. Same-target requests in flight SHALL coalesce. A retry after failure SHALL use a fresh epoch, even for the same step. Only the current acknowledgement SHALL unlock waiting actions. Closing or replacing a run SHALL cancel queued work and ignore late results.

#### Scenario: Wait, refuse and explicitly retry

- **WHEN** a jump is waiting, a step is requested twice, and the service refuses or times out
- **THEN** there is one in-flight restore, no live step or gameplay frame runs, the reason is visible and queued advances are cleared.
- **AND** a subsequent single step requests synchronization again and advances exactly once after the new response.

#### Scenario: Reject stale service replies

- **WHEN** a delayed response or a duplicate epoch arrives after a later seek or disposal
- **THEN** the server rejects stale epochs, the previous response cannot unlock the current run, and the current valid response still settles it.

### Requirement: Reversible live input suspension

Playback and temporary trajectory sampling SHALL suspend the applicable live samplers and restore each participating App's exact previous enabled set on exit, failure or disposal. Nested users SHALL keep samplers suspended until the last owner exits. Absent default hooks SHALL be safe. Missing explicitly requested hooks SHALL fail without leaving a partial suspension.

#### Scenario: Scene changes after a rewind

- **WHEN** a game with input and scene samplers replays a recorded transition, returns to live control and requests another scene
- **THEN** the recorded transition occurs exactly once, the live request completes on the next fixed step and live controls respond.

#### Scenario: Temporary or failed sampling

- **WHEN** a baseline preview succeeds, fails or is cancelled inside playback, including a reference App with an initially disabled sampler
- **THEN** no live sampler runs during playback, and each original enabled set is restored exactly when its final owner exits.

#### Scenario: Minimal game and setup error

- **WHEN** a game missing one or both default samplers rewinds and continues, then a caller requests an explicit list containing a missing hook
- **THEN** normal return succeeds, the explicit request reports the missing name, and previously active samplers still work.

### Requirement: Continuous non-destructive history playback

Live play SHALL record fixed steps automatically. Starting playback in history SHALL consume recorded inputs only, at the chosen presentation speed, and pause at the recorded end. Seeking or stepping within history SHALL clamp to the retained range. Only a live paused session SHALL advance by new live steps through ordinary step controls.

#### Scenario: Replay a suffix twice

- **WHEN** a user records 153 steps, seeks to 49, starts playback, changes speed, pauses, seeks back to 49 and plays to the end
- **THEN** both passes through matching positions reproduce their recorded hashes, no live input is sampled, all 153 steps remain available and playback rests at 153.

#### Scenario: Step across an endpoint

- **WHEN** history is at 149 of 153 and a user steps forward ten, then one more
- **THEN** the cursor and end both remain 153 with no queued live steps, and replay from the end begins at the first retained step.

#### Scenario: Pause a live recording

- **WHEN** live play pauses without opening history and the user requests a single step
- **THEN** one new live input is sampled and recorded, and the session remains paused.

### Requirement: Explicit takeover and reversible experiments

Taking control from a verified historical position SHALL start one separate attempt at that boundary, retaining the source inputs, checkpoints, sandbox state and original cursor. An explicit sandbox edit SHALL identify its scope and use an attempt. Returning to the original SHALL restore its own state and history. Replacing an attempt with pending work SHALL require an explicit disposition.

#### Scenario: Try a different action and return

- **WHEN** a user takes over at 49 of 153, plays five different steps and returns to the original
- **THEN** the attempt has its own suffix through 54, the original reopens at 49 with all 153 steps, and its original tail, saved values and state hash are recoverable.

#### Scenario: Change an initial value or one step

- **WHEN** an author accepts an initial-value experiment or a step-40 override on history
- **THEN** the initial edit recomputes the attempt from the start, a step edit preserves earlier checkpoints, and the source recording and project files remain intact in both cases.
- **AND** only selected eligible initial changes can be promoted through an undoable authoring command.

#### Scenario: Leave with pending work

- **WHEN** a user starts a second attempt, returns, restarts, stops or requests a replacement run with unpromoted edits
- **THEN** cancelling keeps the active run, cursor and edits, a failed promotion leaves them recoverable, and an explicit discard affects only the chosen pending work.

### Requirement: Session permissions during playback

All action routes SHALL enforce the same playback permissions. Seeking, waiting for services, fault recovery, divergence, remote observation, rollback multiplayer and detached live services SHALL constrain the same actions in commands, shortcuts and the view. Historical playback SHALL NOT issue live external writes.

#### Scenario: Respect authority and recovery

- **WHEN** a user requests local takeover, writeback or a live service write while observing a remote room or a synchronized multiplayer timeline
- **THEN** the action is refused with its reason, the original network authority is preserved and available read-only navigation and remote catch-up still work.

#### Scenario: Recover from a failed step

- **WHEN** a step fails or service sync is pending and the user requests control
- **THEN** execution cannot advance from a partial state, scrubbing to a valid earlier position remains possible and takeover requires a verified synchronized boundary.

### Requirement: Spatial playback at a selected step

Simulation-driven 3D poses SHALL derive from the selected step, authored playback controls and display interpolation. Pause, seek, single-step, time scaling, correction and replay SHALL respect the existing time domains. Frame cadence, device clocks, asset readiness and view count SHALL have no effect on simulation state or the pose at a given sample.

#### Scenario: Uneven cadence and pause

- **WHEN** the same run reaches a clip boundary at two frame rates, pauses, repaints repeatedly, single-steps and resumes at half speed
- **THEN** corresponding samples agree, paused poses stay fixed, one step advances once and the resumed clip follows scaled game time

#### Scenario: Seek across a clip transition

- **WHEN** the player seeks from a completed transition into a partially blended pose and steps forward again
- **THEN** both clip samples and the blend weight agree with uninterrupted playback at those steps and no presentation callback advances the transition twice

#### Scenario: Restored step with late assets

- **WHEN** the player seeks backward while a model is loading and later returns to the captured tail
- **THEN** the first available pose samples the current requested time, the tail restores its recorded state, independent presentation state follows its own lifetime and no crossed cue fires during scrub

### Requirement: Recordable spatial interaction

A pick SHALL be presentation input. A gameplay action derived from it SHALL enter simulation as a validated, recorded step input with stable game identity or world coordinates. Configured spatial pointer samples SHALL travel with their seat's action bytes. Replay SHALL consume inputs at their original boundary independently of renderer availability. Inspection and scrubbing SHALL obey existing live-input suspension.

#### Scenario: Pick during live play

- **WHEN** a hit is converted to a game command for the next eligible step and the recording is replayed headlessly
- **THEN** the same command executes once at that step, clears before the step hash and produces the same state sequence without another pick

#### Scenario: Pick crosses a seek

- **WHEN** a GPU result from live play arrives after a seek or a switch to read-only history
- **THEN** it cannot enqueue a command into the inspected state or a later live session

#### Scenario: Replay a split-screen shot

- **WHEN** a 900-step two-seat recording includes impulses, missed plane hits and a held portrait, then replays headlessly and after seat reassembly and rollback
- **THEN** inspectors and gameplay observe matching tagged samples and per-step hashes at every original boundary without a camera query or device input

#### Scenario: Restore an incompatible input history

- **WHEN** a replay, checkpoint, room or tool supplies the wrong spatial mode, canonical plane or layout version
- **THEN** the consumer identifies expected and received layouts and the need for a matching recording before replacing current state

#### Scenario: Suspend a pending pointer

- **WHEN** live capture is suspended for scrub, a stale sample arrives and the run returns to live play
- **THEN** the history stays read-only, injected valid action bytes flow through the normal capture boundary and the first live sample uses only the current published view

### Requirement: Spatial capture provenance

A captured picture SHALL identify the displayed step, simulation hash, project snapshot and camera set. A missing model, failed pass or stale device generation SHALL surface the incomplete evidence instead of attributing an older picture to the requested step.

#### Scenario: Device interruption at capture

- **WHEN** capture is requested for a selected step during recovery
- **THEN** the result either contains that step's complete restored picture with matching provenance or reports the unavailable frame and reason

### Requirement: Physical history at a selected step

Playback, save loading, paused inspection and compatible system reloads SHALL restore the physical scene for the selected boundary. Reading it SHALL neither step the game nor replay side effects. A solver or geometry identity change SHALL invalidate incompatible live state before resuming.

#### Scenario: Seek onto a checkpoint

- **WHEN** a user seeks directly to a checkpoint where a crate presses a plate and a motor holds a gate, immediately queries contacts and then resumes
- **THEN** zero simulation steps are needed to inspect the checkpoint, the plate is active, the motor resumes under load and no duplicate entry event fires

#### Scenario: Change code while paused

- **WHEN** a compatible gameplay system is replaced during a paused contact
- **THEN** the selected tick and immediate query results agree with the pre-reload state and one forward step consumes each pending request once
- **AND** replacing the solver format or geometry requires the existing incompatible-reload path

#### Scenario: Damaged initial physics state

- **WHEN** a saved World or a recording's initial checkpoint matches the game layout and container length but carries an invalid solver image
- **THEN** import identifies the damaged state before replacing the active game, and its previous contacts, inputs and next step remain usable

### Requirement: Recorded physics changes

Gameplay actions derived from visual selection and permitted paused physics edits SHALL use recorded simulation inputs or existing edit boundaries. Preview and cancellation SHALL have no simulation effects. Accepted changes SHALL wake affected bodies and invalidate stale support when the change commits.

#### Scenario: Move a sleeping body's support

- **WHEN** a paused edit removes support from under a sleeping crate, the game advances once, then replays headlessly through the edit
- **THEN** both runs wake the crate at the same boundary, it falls, the old pair ends once, and subsequent poses and hashes agree

#### Scenario: Camera-derived impulse

- **WHEN** a recorded run applies an impulse selected from the rendered view and replays without graphics
- **THEN** the same body lifetime receives the same impulse once at the recorded step independent of device input or animation sampling

### Requirement: Rollback and authoritative rooms

Corrected and late-joining simulations SHALL reproduce confirmed per-step hashes and ordered physical events for the same inputs. Predicted effects SHALL obey existing confirmation rules. Physics SHALL respect room step boundaries, including a freeze that occurs during a multi-step frame.

#### Scenario: Late input during contact

- **WHEN** delayed input changes a character's path during a pressure-plate contact, a peer rewinds and a spectator joins mid-motion
- **THEN** all confirmed histories from the shared boundary match an uninterrupted run, including sensor exits and hinge motion, and each confirmed presentation effect plays at most once

#### Scenario: A room finishes on the first available step

- **WHEN** a host schedules several steps and the first step finishes the round
- **THEN** the frozen room executes no remaining physics steps, retains that boundary's contacts and accepts no further movement until the room advances again

### Requirement: Displayed rig samples and history

Projection, rays, picking and capture SHALL use the same published rig sample for the selected frame and destination. Preparation and inspection SHALL consume zero orbit input or transition time. Restore, seek, teleport, reparent discontinuity or replacement of a view SHALL discard stale motion and obstruction history.

#### Scenario: Preparation and a held texture

- **WHEN** a shot is prepared twice before drawing, its texture is held while the subject moves and a user picks the held image
- **THEN** the first draw consumes each control once, live projection and rays agree and the texture pick refers to its last published sample

#### Scenario: Orbit while a texture is held

- **WHEN** orbit deltas are queued while a texture is held and the World is restored, the subject is replaced or either transform snaps before redraw
- **THEN** the held image remains available, the next successful draw applies only deltas submitted for the new binding and timeline, and an uninterrupted hold retains all pending deltas

#### Scenario: Seek during recovery

- **WHEN** a camera is easing back from a door when the target teleports and playback restores an earlier state at the same tick
- **THEN** the next view uses the new sampled subject and committed scene immediately, and repeated paused inspection produces no extra motion

#### Scenario: Replay a shot-derived action

- **WHEN** a player aims through an offset split viewport during a blend and the recorded action runs headlessly
- **THEN** the validated world action executes once, without resampling the view, and the step hashes match the rendered run

### Requirement: Inspect rollback memory and correction cost

Playtest reports SHALL expose logical, resident, scratch and peak history bytes, retained tick and shared page counts and direct measurements for capture, hash, restore and correction. Reports SHALL distinguish pure resimulation from network frames including recapture, rendering and deduplication. Exported checkpoints SHALL be self-contained.

#### Scenario: Correct the same encounter at three distances

- **WHEN** the same 32-unit encounter receives corrections of zero, one and ten steps and a spectator loads an exported checkpoint
- **THEN** the report gives separately timed distributions for each correction and whole network frames, confirmed hashes and collision order match uninterrupted replay and each confirmed sound plays once

#### Scenario: Compare a fixed rollback workload

- **WHEN** five warmed runs of the 900-step seed 42 recording retain 60 valid ticks and measure at least 1,000 checkpoint cycles per run
- **THEN** the report compares full snapshot size and peak history including scratch with the 1.50 MiB and 48 MiB baselines, and median run statistics meet the P0 limits of 0.24 ms mean full capture, 0.32 ms mean hash and 2.0 ms p99 restore
- **AND** mean transform costs stay within 0.10 ms per step and 0.12 ms per presentation frame, and measured p95 for restore plus ten steps stays within 16.67 ms

### Requirement: Replay storage follows retained steps

Replay checkpoints SHALL use the configured cursor, recent and archive intervals. The size of an image or recording SHALL NOT impose an additional byte ceiling on capture, playback or a local attempt. Raw recording readers and writers SHALL enforce representable step numbers, resource widths, complete payloads and valid delta ranges.

#### Scenario: Fork and discard replay history

- **WHEN** a replay forks at a retained checkpoint, changes its suffix and returns to the original
- **THEN** the original checkpoints and cursor remain available and discarded entries release their references

#### Scenario: Seek through archived steps

- **WHEN** a backward seek or a budgeted seek crosses recent-checkpoint intervals older than the retained window
- **THEN** only positions needed by the cursor or eligible for archive retention capture a World image and sandbox state
- **AND** the resulting state hash matches uninterrupted replay and the most recent window stays available

#### Scenario: End a session or change its layout

- **WHEN** the owner disposes a playtest or reloads an incompatible layout
- **THEN** it clears its checkpoints even when attempts share the same recording prefix

#### Scenario: Read a large logical input history

- **WHEN** a compact recording has many identical input frames whose expanded size exceeds 128 MiB
- **THEN** the reader and writer preserve every step, input and hash while sharing repeated inputs
- **AND** truncated payloads and overflowing step numbers fail before playback

#### Scenario: Dispatch recordings and portable reproductions by content

- **WHEN** the same raw recording is supplied as binary or as JSON exceeding the diagnostic bundle byte or value count limit
- **THEN** both sources yield the same recorded interval, inputs and hashes and reject incorrect frame lengths
- **AND** a JSON object tagged as a portable reproduction must pass all envelope size, structure and evidence checks

#### Scenario: Revisit a test run with edits between steps

- **WHEN** a recorded test run changes the World between steps more than 100 times
- **THEN** the run can still rewind to earlier edits and discards only the abandoned future
- **AND** a jump over unrecorded steps still reports the gap

### Requirement: Per-player settlement in a paired playtest

A paired Web playtest SHALL accept a game's explicit settlement for the current player and room incarnation before or after transport closure. It SHALL preserve both views, allow only the focused view to operate its results and lobby, and treat an unexpected live disconnect as recovery.

#### Scenario: One participant finishes first

- **WHEN** A finishes, returns and requests a rematch while B continues playing
- **THEN** A can operate the lobby, B keeps the same live seat and continues advancing, and A waits for B before requesting a new match
- **AND** focus changes release held inputs and prevent input in the unfocused view

#### Scenario: The room closes before results arrive

- **WHEN** both sockets close, recovery is refused and the game retrieves the players' results
- **THEN** both result screens remain mounted and responsive under focus, including when a terminal baseline grants no further control

#### Scenario: Lose a live connection

- **WHEN** a participant loses a connection without settlement, including in a later round
- **THEN** gameplay input is suspended until ordinary recovery restores that player in the same room and seat through a new baseline and control mapping

#### Scenario: A pending assignment closes before control starts

- **WHEN** a focused player is still in the lobby and the pending room connection opens or closes before that round's first control mapping
- **THEN** the player can still operate the lobby and held actions are released before gameplay starts
- **AND** a replacement connection during live recovery keeps gameplay input suspended until control resumes

#### Scenario: Release a provisional seat

- **WHEN** the game confirms a reservation was cancelled or rejected before either player has installed a baseline or settled
- **THEN** the host releases only the matching provisional connection and seat, preserves both authenticated players and keeps the current round and documents
- **AND** either player can queue again and use a seat the server has reassigned, including in the same room incarnation

#### Scenario: Withdraw during the initial handshake

- **WHEN** the game confirms cancellation of a ticket before its socket opens in the view
- **THEN** both views stay mounted and the host retires that connection attempt, including any provisional bridge already registered for it
- **AND** a delayed upgrade for that attempt cannot take a seat or close a newer connection
- **AND** a current upgrade with invalid admission evidence or an invalid negotiated protocol still fails the pair

#### Scenario: Protect a live or unconfirmed seat

- **WHEN** a connection closes without confirmation, or a cancellation names an obsolete connection, the wrong room incarnation or a round that has already installed a baseline
- **THEN** the host preserves the original seat and all checks on admission and recovery

### Requirement: Joint admission to a subsequent paired round

The host SHALL release both rematch requests together only after both players consent to the same game-supplied pool and both previous bridges close. A new round SHALL preserve the authenticated player of each view, require a fresh common room incarnation, distinct seats and the negotiated protocol, and reject stale activity.

#### Scenario: Resolve incompatible choices

- **WHEN** both views request a rematch with different pool keys
- **THEN** both requests return `mismatch`, both players return to settled and the round stays open without issuing a grant
- **AND** the players can choose again and receive `ready` for a shared pool after both sockets close

#### Scenario: Withdraw and renew consent

- **WHEN** one player withdraws a pending request before the other joins
- **THEN** both stay out of matchmaking until the first consents again and both previous bridges close
- **AND** both enter the same next room without reloading either view
- **AND** a late withdrawal, vote or decision from an earlier request cannot complete or withdraw a newer one

#### Scenario: Validate new admissions

- **WHEN** the new room assigns different seats or reuses a room name with a fresh incarnation
- **THEN** each player becomes playable only after its own baseline and control handoff
- **AND** a changed subject, reused incarnation, divergent room, duplicate seat or protocol mismatch fails the pair

#### Scenario: Ignore expired activity

- **WHEN** an old report, cancellation, disconnect request or socket completion arrives after a round or backend transition
- **THEN** it cannot change readiness, subject, input ownership or admission in the current round

### Requirement: Declared terrain inputs to recorded simulation

Projects MAY declare that fixed steps sample terrain. CLI and Editor Play SHALL include declared heightfield names, grid dimensions, extents, heights, placement sources and effective world transforms in the recording identity. Tint, materials, render detail and terrain used only for display SHALL preserve simulation compatibility.

#### Scenario: A changed terrain affects construction

- **WHEN** a designer raises one vertex, resizes a survey, switches a terrain source, or moves the terrain through a parent or a mixed game and display anchor
- **THEN** a recording made from the earlier simulation identifies different content
- **AND** an unsaved Play capture and the same inputs saved and recorded from the command line identify the same content

#### Scenario: A running simulation has already captured the ground

- **WHEN** an author changes an input that affects terrain sampling during Play
- **THEN** fixed steps and replay continue with the captured inputs or Play requests a restart before publishing the incompatible revision
- **AND** undoing an incompatible edit restores compatibility without altering the original recording

#### Scenario: Repaint without changing the simulation

- **WHEN** the author changes only surface tint or another display property
- **THEN** the recording remains compatible and the visual edit can be displayed in Play without restarting the simulation
- **AND** a project that uses terrain only for display can still change its placement as artwork

### Requirement: Fixed-step sequence movies

A movie SHALL start a fresh game from the selected sequence's scene, parameters, seed and frozen project inputs with isolated storage. It SHALL present step zero and every subsequent step in the half-open sequence interval. Output frame `i` samples step `floor(i × step rate / frame rate)`. The final picture lasts through its frame interval. Each picture SHALL reflect the same displayed step and state as the game, with models, effects, fonts, captions and interface settled before capture.

#### Scenario: Cold start and handoff

- **WHEN** a 60 Hz sequence of 121 steps is rendered at 30 fps with a delayed font and an animated actor
- **THEN** the 61 output pictures show steps 0 through 120 in increments of two, the first title uses the loaded font, the last picture precedes handoff and running the export again reproduces the captured simulation hashes

#### Scenario: Incomplete presentation

- **WHEN** a required model fails, a frame cannot settle or the game advances at a different rate from the sequence
- **THEN** capture fails with the affected asset or step and leaves the player's storage untouched

### Requirement: Same-run sequence sound

The movie SHALL contain the stereo mix of the recorded run including ambient loops, spatial and one-shot sounds, bus automation and music layers. Onsets and clip offsets SHALL use the game's fixed-step clock with the device's scheduled delays, independently of capture speed, audio hardware, user gestures and picture cadence. The reported cue evidence SHALL identify actual played sources and their positions on the output timeline.

#### Scenario: Cue between two pictures

- **WHEN** a 60 Hz game starts a sound on step 3 between pictures of steps 2 and 4 at 30 fps and the encoder stalls
- **THEN** the sound begins at sample 2400 of the 48 kHz mix plus its authored delay, the event appears once and the loop under it stays continuous

#### Scenario: Late decode and changing mix

- **WHEN** a sound loads during capture while music changes sections, a voice fades and a second voice changes pitch or pan
- **THEN** the mix includes the loaded sound at its scheduled time and applies the changes from the same game run, or reports a decoding failure with the source path

### Requirement: Restore a live sequence checkpoint

Tools driving a fixed-step sequence without recorded input SHALL be able to restore the latest retained world and sandbox at or before the requested step. They SHALL own checkpoints per run and invalidate affected history on edits. A miss SHALL leave the live state intact. Restoring SHALL advance no simulation step and sample no input.

#### Scenario: Rewind and resume a sequence

- **WHEN** the author seeks before the first checkpoint, then back through an archived boundary and continues forward
- **THEN** the miss reports no checkpoint, the restored world and sandbox belong to the same step and resumed playback matches the original run
- **AND** a second sequence cannot consume the first sequence's history

### Requirement: Declared scene-only support geometry

Projects MAY declare scene-derived geometry read by their fixed-step support queries. CLI and Editor Play SHALL include this projection in recording identity even if no separate asset file supplies it. Every asset-backed placement SHALL still resolve its declared source or fail with the missing path.

#### Scenario: Reposition a walkway

- **WHEN** the effective transform of a declared walkway changes through its parent
- **THEN** an earlier recording identifies different content and Play preserves its captured layout until restart
- **AND** restoring the original transform restores compatibility

#### Scenario: Refinish a walkway

- **WHEN** a display-only property changes and all declared support geometry and other simulation inputs stay identical
- **THEN** the recording and the current Play capture remain compatible

### Requirement: Independent local players in one authoritative room

A paired playtest SHALL use two real game instances with distinct authenticated sessions, input streams and committed seats on one room incarnation. The developer SHALL see each label, seat, protocol and readiness outside the game. An assignment or protocol mismatch SHALL fail the pair explicitly.

#### Scenario: Control A and B in turn

- **WHEN** a developer starts the pair in one browser profile, moves A, transfers focus while holding a trigger and moves B
- **THEN** the two views have different authenticated subjects and seats, only the focused actor receives its new input and A releases held actions
- **AND** both views show the same room and selected protocol and report playing only after their respective baselines and start mappings

#### Scenario: Fail to acquire the second identity

- **WHEN** the second login fails, reuses the first subject or lands in another room
- **THEN** the pair reports the affected peer and stage, cannot claim two ready players and releases partial resources

### Requirement: Local peer recovery and observation rights

One local participant SHALL be able to disconnect and resume under its original identity while the other continues. Recovery SHALL use ordinary ticket and baseline processing. Remote and synchronized inspection SHALL enforce existing read-only authority on every control path.

#### Scenario: Recover B during a live duel

- **WHEN** B's real connection closes during play and B resumes within grace while A continues moving
- **THEN** A's seat and progress persist, B sees reconnecting and returns to the original actor and current state through a new connection
- **AND** B's previous held actions and delayed close callback have no effect on the resumed seat

#### Scenario: Observe a live or historical room

- **WHEN** an observer requests takeover, changes a live input, disconnects a participant or tries to write a historical result
- **THEN** each action is refused with a reason, read-only observation remains available and the recorded and live room authority is preserved

### Requirement: Development identity isolation from delivered games

The paired launch SHALL keep signing keys in server processes and isolate peer credentials from other views, diagnostics and stored evidence. Only local development SHALL expose the paired page and its controls.

#### Scenario: Inspect output and packaged clients

- **WHEN** the developer captures launch output, a failed admission, a report and release bundles for Web, WeChat and Douyin
- **THEN** URLs, status, logs and reports disclose no signing keys, tokens or ticket headers and all releases exclude paired controls and loopback routing

### Requirement: Comparable 2D production traces

A run SHALL identify game and content revision, seed, host, device, graphics and physics configuration, input recording and workload boundaries. Reports SHALL pair per-phase counts and P50, P95 and P99 durations with frame, simulation, correction, submission, upload, memory and available GPU evidence.

#### Scenario: Repeat a crowded match

- **WHEN** five warmed runs of at least 600 rendered frames each follow a fixed battle, room transition and restart, with cold startup captured separately
- **THEN** the report retains the raw samples, first playable input and response, first-use costs, draw breaks, memory peak and comparable distributions by phase and marks missing GPU measurements unavailable

#### Scenario: Detect drift through correction

- **WHEN** compatible JavaScript runtimes run identical Box2D contact, moving platform and network inputs with 0, 1 and 10 steps of correction
- **THEN** each confirmed step has matching simulation and event evidence or the first divergent step, runtime and affected identity are reported with rerunnable inputs

### Requirement: Action trial replay through corrections

A trial SHALL preserve its input, initial state and action observations through seek and correction. Presentation events SHALL be attributable to an occurrence and repeated inspection SHALL be side-effect free.

#### Scenario: Revisit an impact

- **WHEN** a ten-step correction crosses a multi-hit attack and the same interval is inspected twice
- **THEN** confirmed hits, damage, target motion and stop length match uninterrupted play, legitimate repeated hits retain distinct identities and audio or camera impulses never double-fire

#### Scenario: Branch an attempted cancel

- **WHEN** the author substitutes one input after a checkpoint and compares trials
- **THEN** both recordings remain available with the first changed step and outcome and neither trial writes to live saves or services

### Requirement: Bounded remote device traces

An explicitly enabled development session SHALL capture a bounded window of original device frames and matching replay inputs. Frame, step, build, asset revision and device generation SHALL survive delayed delivery, loss and export. Release builds SHALL exclude the capture transport and controls.

#### Scenario: Lose the connection during capture

- **WHEN** a phone disconnects while sending a spike and reconnects after the sample window wraps
- **THEN** the editor identifies gaps and expired records, retains completed evidence, bounds pending bytes and stops all collection on detach

#### Scenario: Inspect a different build

- **WHEN** a developer opens the trace against changed game code or assets
- **THEN** the original frame remains inspectable, exact replay is refused and a compatible candidate run is separately labeled

### Requirement: Playable 2D integration campaigns

Each published 2D reference game SHALL include a complete playable loop, failure and retry, a recorded success route, visual checkpoints, a performance workload and a first-divergence report. The public content SHALL run independently of any private production game.

#### Scenario: Survive a cooperative arena

- **WHEN** two players face a projectile wave, change equipment, move behind cover and defeat a boss through a late input and reconnect
- **THEN** both agree on hits, equipment and rewards, the occlusion and portrait samples match, and a new round drops prior effects and actors

#### Scenario: Cross a pixel platform level

- **WHEN** a player uses buffered jumping, coyote time, a slope, a one-way floor and a moving lift through a camera boundary and correction
- **THEN** the landing, attack and finish steps reproduce, pixel alignment holds and death returns to the intended checkpoint

#### Scenario: Grow and reload a settlement

- **WHEN** a player expands a map across a chunk edge, redirects at least 100 units, demolishes a crossing and saves before reopening
- **THEN** the economy, route availability, unit goals and selected UI agree with uninterrupted play and a reachable objective can be completed

### Requirement: Inspect displayed directional sprites

During replay, an author SHALL be able to compare the intended source sample, delivered texture and actual displayed placement for a selected actor. Evidence SHALL identify the recorded step, presentation time, camera, direction, held frame, anchor and actual motion relative to its support. Inspection SHALL preserve the recorded inputs, simulation hashes and collision path.

#### Scenario: Locate an error introduced by packing

- **WHEN** a texture is delivered with its trimmed origin shifted by one pixel
- **THEN** the comparison identifies the affected frame and offset at the delivery stage while retaining the original contact measurement

#### Scenario: Measure motion between texture changes

- **WHEN** the display updates twice per sprite interval and the actor moves during the held frame
- **THEN** the report separates the peak at texture changes from the peak across all displayed frames and identifies the worst display time

#### Scenario: Stop against a wall on a moving platform

- **WHEN** the actor's movement is clipped by collision and the replay is paused, restored and resumed
- **THEN** comparison uses applied support-relative movement and accounts for root translation once
- **AND** missing support or screen evidence is marked unavailable for the affected range

### Requirement: Spatial frame provenance

A developer SHALL be able to inspect a bounded history per App that identifies the frame, timeline epoch, step and step count, request and callback owners, actual frame calls and screen presents. The history SHALL distinguish callback CPU time, display intervals and available GPU time. Inspection SHALL preserve simulation bytes, RNG use, replay state and the selected step.

#### Scenario: Attribute two callbacks in one display interval

- **WHEN** one driver callback advances three steps and writes two offscreen targets while an orientation refresh runs at the same timestamp
- **THEN** the trace shows both callers, one driver frame, three steps and one screen present, with offscreen writes counted separately
- **AND** two actual game frames in the same interval would remain separately visible with their owners

#### Scenario: Rewind and inspect a frame again

- **WHEN** a paused run rewinds ten steps, replays identical input and requests old and new frames with the same step number
- **THEN** retained samples identify their own epoch, expired entries report absence, and subsequent hashes and event order match an unprofiled run

### Requirement: Capacity pressure by owner

Frame inspection SHALL expose used, peak, capacity, rejected count and units for each reporting owner, and a byte breakdown for the selected simulation snapshot. Warnings SHALL fire once per crossing at 80% and 95% and rearm independently after usage falls five percentage points below the corresponding threshold. Failures SHALL identify owner, step, required and available capacity.

#### Scenario: Cross and rearm one threshold

- **WHEN** usage reaches 1,100 of 1,280 entities, stays there, rises to 96%, drops to 89% and returns to 96%
- **THEN** the first crossing reports 85.9% once, the higher threshold reports twice and the lower threshold stays latched

#### Scenario: A simulation resource rejects a write

- **WHEN** an authoritative owner rejects work at capacity while a presentation pool sheds optional work
- **THEN** inspection distinguishes both owners and rejection counts, the failed simulation step stays unpublished and snapshot contributors reconcile with the complete captured size

### Requirement: Comparable spatial workload measurements

Benchmark reports SHALL identify the input and environment, actual workload, cold and warmed sample counts, mean, nearest-rank p50, p95 and p99 and maximum per run. They SHALL expose median and worst runs separately by host and disclose missing measurements and workload differences.

#### Scenario: Compare instrumentation overhead

- **WHEN** five warmed runs of the same recorded 32-unit seed 42 workload alternate basic counters on and off
- **THEN** the median added CPU cost is at most 0.10 ms per frame with equal inputs, steps, events, quality and visible content
- **AND** a comparison with skipped units, missing collisions or reduced resolution reports the mismatch instead of passing the performance gate

#### Scenario: Distinguish sustained work from a resume delay

- **WHEN** a repeated mobile workload runs more slowly near the end, with a background interval and a foreground stall between repetitions
- **THEN** the report compares matching active repetitions by sample count, p95 frame interval and share over two periods, retains the active stall and reports the resume delay separately
- **AND** a changed quality setting or missing matching repetition makes the comparison inconclusive, and absent temperature readings leave the cause of the slowdown unknown
