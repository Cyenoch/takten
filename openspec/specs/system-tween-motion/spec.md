# Tween & Motion

## Purpose

Takten motion separates into two layers: procedural TypeScript motion (`@takten/tween` and `@takten/ui` `timeline()`/`animate()`) for dynamic and staggered motion, and one unified declarative timeline kernel (`@takten/animation` `UnifiedTimelinePlayer` + pluggable `TimelineTargetAdapter`s for Entity Components, UI Nodes, Camera, Audio Cues, and Sub-Clips, alongside TS-as-Data `defineMachine` / `extendMachine` state machines and `.clip.json` / `.machine.json` / `.skin.json`). Path owns curves, markers and follow progress. Simulation motion updates ECS data. Presentation motion may update local state only.

## Requirements

### Requirement: Fixed-step tween scheduling

The system SHALL express simulation scheduling in fixed steps and support sequencing, parallel composition, repeats, yoyo, stagger and explicit cancellation or replacement. The system SHALL resolve competing field writes deterministically and report conflicts between independently scheduled systems and use shortest-arc angular interpolation while writing the exact terminal value.

#### Scenario: Fixed-step tween scheduling

- **WHEN** a test will tween from 3 radians to -3 radians through the shortest arc
- **THEN** Replacement preserves a single writer and the endpoint is exactly -3. Restore mid-tween and verify step values and timing.

### Requirement: Animation layers and rollback

The system SHALL keep simulation tween, clip and path progress restorable and support motion cues with deterministic ordering and no duplicate presentation delivery. Layer weighted, additive and priority-controlled poses. Skin swaps preserve animation progress. The system SHALL resolve IK and secondary bone motion in stable order and expose explicit capacity failures.

#### Scenario: Animation layers and rollback

- **WHEN** a test will trigger layered reaction and recoil, swap a skin, and finish both layers
- **THEN** Pose remains continuous and settles to its underlying values. Drive root motion into a wall on the first motion step and verify no clipping and replay parity.

### Requirement: Paths and physics root motion

The system SHALL apply path progression and root motion in the required physics phase. Root motion goes through collision resolution. The system SHALL resolve authored path samples, markers, waits, nearest points and endpoint behavior consistently. Multiple markers crossed by one step fire in traversal order.

#### Scenario: Paths and physics root motion

- **WHEN** a test will cross three path markers in one step and pause at a configured marker
- **THEN** Restore while waiting and verify identical marker order, position and departure step. Inspect active animation layers and parameters without changing the hash.

### Requirement: Local motion and freeze

The system SHALL support local springs, squash, flash, camera kick and temporary freeze without modifying collider shape for visual effects and scope local freeze to intended animation and tween targets and retain user pause independently.

#### Scenario: Local motion and freeze

- **WHEN** A temporary local freeze expires while user pause is active
- **THEN** Target motion stays paused until user pause is released. Visual squash leaves colliders unchanged.

### Requirement: Presentation sprite sequence playback

The sprite plugin SHALL advance a `SpriteAnimation` in the presentation world using elapsed scaled frame time. An editor single-step SHALL advance it by one simulation step. The associated sprite SHALL show the sampled texture in the current frame. A non-looping sequence SHALL stop on its final frame.

#### Scenario: Slowing a presentation sequence

- **GIVEN** a non-looping sprite sequence in the presentation world
- **WHEN** simulation time is held and then released
- **THEN** the sprite keeps its frame during the hold, resumes from that frame, and finishes on its final texture.

### Requirement: Per-entity presentation marker subscriptions

`@takten/animation` SHALL provide `onEntityMarker(target, entity, handler)` to subscribe to presentation markers emitted for a single entity without maintaining a global listener map. The subscription SHALL return an idempotent manual disposer and SHALL automatically unsubscribe when the entity is destroyed. Calling `onEntityMarker` with a non-presentation target or a non-active entity SHALL fail explicitly.

#### Scenario: Entity destruction cleans up marker listener

- **GIVEN** a presentation entity subscribed via `onEntityMarker`
- **WHEN** the entity is destroyed before a subsequent presentation frame crosses a marker
- **THEN** the handler stops firing and the listener entry is removed without leaking.

#### Scenario: Manual disposer unsubscribes early

- **GIVEN** a presentation entity subscribed via `onEntityMarker`
- **WHEN** the caller invokes the returned disposer
- **THEN** subsequent marker crossings on that entity do not invoke the handler.

### Requirement: Synchronous post-seek pose sampling

`seek(target, entity, seconds, options)` SHALL default to deferred sampling on the next frame or step (`sampleNow: false`) and SHALL support `sampleNow: true` to sample the entity's pose, sought sub-clips, and `SkinSet` dressing synchronously. In presentation mode with `sampleNow: true` and `emitMarkers: true`, crossed forward markers SHALL be delivered synchronously right after posing and consumed before the next frame.

#### Scenario: Reading animated components immediately after seek

- **GIVEN** an entity with an animation clip or state machine and a sub-clip part
- **WHEN** the caller calls `seek(target, entity, seconds, { emitMarkers: true, sampleNow: true })`
- **THEN** animated component fields on the entity and sub-clip parts reflect the target time immediately before `app.frame()` runs
- **AND** crossed forward markers are delivered synchronously after the pose update and are not re-emitted on the next frame.

### Requirement: Actionable clip JSON validation diagnostics

Clip JSON validation SHALL report `DocumentError` issues with file, JSON pointer path, expected shape, and an example when a track lacks `{ "keys": { ... } }`, supplies a non-object or empty `keys`, omits `"value"` in a keyframe object, or supplies wrong keyframe value types (including `0`/`1` on boolean tracks).

#### Scenario: Invalid clip track wrapper or boolean keyframe

- **GIVEN** a clip JSON document with a track missing its `"keys"` wrapper and a boolean track keyframe using `1` instead of `true`
- **WHEN** `parseClip` or `normalizeClip` validates the document
- **THEN** the thrown `DocumentError` identifies each failing track/keyframe JSON pointer, states that keyframes must be wrapped in `"keys"`, and states that boolean tracks require `true` or `false` rather than `0`/`1` numbers with an example.

### Requirement: Canonical state machine transition trigger validation

State machine document normalization (`normalizeMachine`, `parseMachine`, `serializeMachine`) SHALL require every transition to specify at least one active trigger (`when`, `atEnd: true`, or `after`). Transitions whose sole trigger is `after: 0` SHALL preserve `"after": 0` in canonical JSON so repeated normalization and serialization remain idempotent, while `atEnd: false` without `when` or `after` SHALL be rejected with a `DocumentError`.

#### Scenario: Round-tripping immediate and disabled-atEnd transitions

- **GIVEN** a `.machine.json` transition with `{ "from": "a", "to": "b", "after": 0 }` and another with `{ "from": "a", "to": "b", "atEnd": false }`
- **WHEN** validating and serializing each document with `serializeMachine`
- **THEN** the `after: 0` transition preserves `"after": 0` across repeated `serializeMachine(JSON.parse(text))` calls, and the `atEnd: false` transition fails validation requiring `"when"`, `"atEnd"`, or `"after"`.

### Requirement: Unified declarative timeline kernel and pluggable target adapters

`@takten/animation` SHALL provide `TimelineDocSchema` and `UnifiedTimelinePlayer` driving multi-target tracks, named `markers`, one-shot `cues`, and nested `subclips` through pluggable `TimelineTargetAdapter`s. `seek(time, { scrub: true })` MUST evaluate all tracks and sub-clips without firing markers or cues, while `advance(dt)` MUST dispatch them in timestamp order with epoch-guarded re-entrancy safety and per-player buffer isolation.

#### Scenario: Multi-target unified timeline scrub, advance, and re-entrant marker safety

- **GIVEN** a validated `TimelineDoc` driving Entity Components (`createEntityTimelineAdapter`), TSX `UiNode` properties (`createUiNodeTimelineAdapter`), Camera (`createCameraTimelineAdapter`), Audio Cues (`createAudioCueTimelineAdapter`), and a nested Sub-Clip (`subclips`) together in one `UnifiedTimelinePlayer`
- **WHEN** callers scrub forward and backward with `seek(time, { scrub: true })`, advance in fixed steps with `advance(dt)`, and invoke `seek` or `reset` inside a marker or cue callback
- **THEN** scrubbing deterministically updates entity components, `GlobalTransform2D`, TSX `UiNode` visual channels (with zero per-frame signal writes or dev warnings), camera state, and sub-clip state without firing any markers or audio cues, `advance(dt)` delivers markers and cues in exact timestamp order including `t = 0` and loop wraps without double-firing, and the epoch guard aborts outer continuation after re-entrant `seek` or `reset`.

### Requirement: First-class TS-as-Data animation state machines

`@takten/animation` SHALL provide `defineMachine`, `extendMachine`, and `enumParam` to author strongly-typed animation state machines in TypeScript with synchronous registration (`animationPlugin({ machines })` and `Animations.defineMachine` / `Animations.machine`). Definitions MUST validate parameters, states, and targets eagerly, expose deeply-frozen `metadata`, and evaluate `when(ctx)` predicates and `anyState` transitions deterministically with snapshot/rollback parity.

#### Scenario: Multi-state TS-as-Data machine with compound predicates, anyState interrupts, and rollback parity

- **GIVEN** a character state machine authored with `defineMachine` and composed with `extendMachine` using `enumParam`, compound TypeScript `when` predicates, `anyState` interrupts (`priority`, `allowSelf: false`), `atEnd`, and `after`, registered synchronously via `animationPlugin({ machines })`
- **WHEN** gameplay drives parameters and triggers via `machineParameters(app, anim.machine(machine))`, triggers an interrupt mid-crossfade, and restores an earlier `world.snapshot()`
- **THEN** transitions evaluate deterministically by priority and declaration order, `allowSelf: false` prevents self-restarts, `extendMachine` leaves the base machine unmutated and deeply frozen, and replaying from the restored snapshot produces identical state hashes and events.

#### Scenario: Eager validation of invalid TS-as-Data machine definitions

- **GIVEN** invalid `defineMachine` configs with an unknown `initial` state, an unknown transition `to` target, an empty state name, duplicate transition IDs, negative `after`, non-finite `priority`, or a transition missing `when`, `atEnd: true`, and `after`
- **WHEN** `defineMachine` is invoked
- **THEN** each invalid definition fails eagerly with a contextual error identifying the machine and offending field.

### Requirement: Group delay and staggered parallel starts

The system SHALL let a tween group wait a delay before its first round and SHALL let a parallel group stagger its members so that member `k`, by its place when the group was created, starts `k` times the stagger after the first in the group's own time, whatever the members' speeds, rounded once to whole steps. The wait SHALL be part of the restorable simulation state and SHALL repeat when an enclosing group starts a new round.

#### Scenario: Staggered members start on evenly spaced steps

- **WHEN** a parallel group of three one-second tweens is created at 60 steps per second with a stagger of 0.1 seconds
- **THEN** the members finish on steps 60, 66 and 72 and the group finishes on step 72

#### Scenario: Stagger ignores member speed and repeats each round

- **WHEN** a parallel group with one repeat and a 0.1-second stagger holds a one-second tween at speed 1 and one at speed 2
- **THEN** the fast member finishes on steps 36 and 96 and the group on step 120

#### Scenario: A member that leaves keeps the others' starts

- **WHEN** the target of the first member of a three-member parallel group of one-second tweens with a 0.5-second stagger is destroyed on step 10 at 60 steps per second
- **THEN** the remaining members still finish on steps 90 and 120

#### Scenario: Group delay waits once before repeating rounds

- **WHEN** a sequence with a 0.5-second delay and one repeat of a 0.5-second tween runs at 60 steps per second
- **THEN** it finishes on step 90, not 120

#### Scenario: Restore during a stagger

- **WHEN** a world is restored to a snapshot taken while staggered members are still waiting
- **THEN** stepping again yields the same state hashes as the first run

### Requirement: Model clips in the shared animation system

Ordinary animation players and state machines SHALL play supplied and authored skeletal actions with speed, hold, looping, phase-aware blending, transition priorities, crossfades, interruption, joint masks and additive or overriding one-shots. One effective driver SHALL compose the base machine, ordered parallel machine layers and one-shots. Missing channels SHALL retain the underlying layer or rest pose. Only the base SHALL supply extracted translation and yaw.

#### Scenario: Run and strike

- **WHEN** an actor blends from walk to run and an upper-body swing and additive recoil overlap the transition
- **THEN** the legs follow the gait, the selected joints combine all active contributions in stable order, and each completed layer releases its influence without a pose jump

#### Scenario: Competing playback owners

- **WHEN** a placement assigns both direct playback and a controller to write the same model pose
- **THEN** the error identifies the entity and the two owners before advancing either path

#### Scenario: Run through a reload

- **WHEN** one full-body actor runs, aims on a weighted upper-body layer, interrupts reload with a reaction and adds recoil
- **THEN** the legs retain gait phase, the masked shoulder is blended once, missing channels preserve lower contributions and only base motion reaches the movement controller

#### Scenario: Synchronize and inspect

- **WHEN** a layer follows an earlier phase, a second advances independently at zero weight and the caller triggers a transition then reads both statuses
- **THEN** the first tracks normalized phase, the second advances its own clock without pose influence and each reports its state, phase, weight, transition progress and binding generation

### Requirement: Deterministic skeletal clocks and cues

Simulation animation SHALL resolve registered events in fixed-step traversal order with the existing active-layer rules. It SHALL honor direction filtering, multiple crossings, interruption, pause, silent seeks and rollback. Presentation markers SHALL obey their World's seek policy. Camera count, resource readiness, visibility and presentation rate SHALL have no effect on simulation events.

#### Scenario: Missed frames and a suppressed hit

- **WHEN** a step crosses a forward-only attack contact while the mesh is offscreen, the action then runs backward and another attack is interrupted before contact
- **THEN** the forward action sends one registered event, reverse travel and the interrupted action send zero hits, and adding a second camera leaves the event trace identical

#### Scenario: Entry, hold and direction change

- **WHEN** an actor starts a ping-pong action with a cue at zero and a forward-only contact halfway through, holds its first pose, advances to the end and returns through the midpoint
- **THEN** the start cue runs once on entry, the hold emits nothing, the outward leg sends one contact and the return leg suppresses it even at positive player speed

#### Scenario: Loop, seek and restore

- **WHEN** a step crosses several loop boundaries, a player pauses and seeks, and the game restores a snapshot during a fade and replays
- **THEN** the active passes deliver their crossings in order, the default seek is silent, restored hashes and simulation events match and irreversible presentation effects occur once

### Requirement: Skeletal sockets and motion extraction

The animation system SHALL provide a deterministic joint and socket pose for gameplay and a corresponding display sample. It SHALL support optional per-step extraction of selected root translation axes and yaw, consuming each extracted component once. The movement controller SHALL decide the applied displacement. Socket references SHALL validate the World, actor generation and target.

#### Scenario: Hit position with no renderer

- **WHEN** a headless actor swings a tool at a known tick and a second actor uses the same asset at a different phase
- **THEN** each requested hand and tool-tip transform matches its own evaluated hierarchy and a destroyed target cannot transfer its attachment to a recycled entity

#### Scenario: Walk into a boundary

- **WHEN** extracted motion crosses a cycle boundary while a movement controller limits travel, then the actor pauses, resumes and rolls back
- **THEN** the request includes the crossed cycle exactly once, the actor moves only the allowed distance, the displayed pose avoids double travel and the restored sequence reproduces all deltas

#### Scenario: Restore with a stride awaiting placement

- **WHEN** a controller has accepted a root delta before a teleport commits and the game restores the placement checkpoint
- **THEN** the next eligible movement consumes the pending delta once alongside that step's independent input, and an idle step after a blocked stride carries no rejected travel

### Requirement: Reach and aim on a skeletal pose

The engine SHALL provide a weighted two-bone reach and a bounded aim adjustment after blending and before socket sampling. Editor, agent and game inputs SHALL use the same target space, bend direction and reach rules. Results SHALL expose the achieved transform, residual error and any degenerate input. An author SHALL be able to key the resulting local rotations.

#### Scenario: Reach a moving grip

- **WHEN** a hand reaches for an in-range grip with a given elbow direction and full weight
- **THEN** segment lengths are preserved, the wrist reaches the target within tolerance and the socket reflects the corrected pose in the same sample

#### Scenario: Goal outside reach or at the pivot

- **WHEN** a foot target lies beyond leg length, the bend hint aligns with the limb or an aim target coincides with its pivot
- **THEN** the output stays finite, preserves the declared reach and angle limits, reports any residual or fallback and reproduces the same result after a restore

### Requirement: One consumer for extracted character motion

A bound motor SHALL consume the simulation actor's extracted translation in its declared local frame and yaw exactly once per advance. It SHALL convert model scale and heading once, combine the chosen root and input channels explicitly, and leave motion clipped by physics spent. The visible pose SHALL reflect the committed body and retain extracted channels at their reference values.

#### Scenario: Quarter turn and a blocked stride

- **WHEN** a uniformly scaled child supplies a local stride and yaw across a loop boundary while its parent faces sideways into a wall
- **THEN** the stride uses the pre-turn heading and model scale, yaw updates once, the wall clips actual travel and removing the wall on an idle step releases no stored stride

#### Scenario: Placement, interruption and restore

- **WHEN** a stride is accepted during placement, playback stops and the game restores that checkpoint before a lateral input
- **THEN** the first motion combines the pending stride once with independent input and the stopped actor issues no new displacement

#### Scenario: Ambiguous binding

- **WHEN** two actors try to drive the same motor, a presentation actor is bound as the producer or a binding has an invalid basis
- **THEN** validation identifies the binding and failing entity before any competing motion is submitted

### Requirement: Gait from solved movement

Animation controls SHALL be able to read the last committed support-relative speed and vertical state. Feedback affecting the next extracted step SHALL use that result exactly once. Visibility, frame cadence and the number of views SHALL have no effect on motion, sockets or simulation cue order.

#### Scenario: Hold against a wall on a lift

- **WHEN** the actor keeps requesting forward movement into a wall while being carried and then resumes walking
- **THEN** the next gait sample sees the blocked relative speed then the achieved walk speed, and the rendered and headless runs agree on contact cues and gameplay socket poses

### Requirement: Planar root displacement and gait

A simulation clip bound to a planar motor SHALL contribute its selected translation once in the declared basis. The motor SHALL spend blocked travel and expose resulting gait to animation on the next advance. A presentation sample or seek SHALL contribute zero motion.

#### Scenario: Lunge on a belt

- **WHEN** a planar actor lunges against a wall on a conveyor, stops the clip and restores before the impact
- **THEN** the resulting step spends the lunge once, excludes belt travel from gait and agrees with uninterrupted play after the wall is removed

### Requirement: Fixed-step platform samples

A simulation path or clip bound to a 2D platform SHALL supply its next pose before character motion and physics. Sampling SHALL advance each clock once, preserve marker order, respect waits and local freezes, and keep subsequent visual evaluation from moving the platform a second time.

#### Scenario: Restore during a wait

- **WHEN** a path crosses three markers, stops at the last, is restored mid-wait and departs in reverse
- **THEN** the uninterrupted and restored runs have identical marker order, departure step, contact events and suffix hashes

#### Scenario: Clip-driven deck

- **WHEN** a simulation clip moves a target below a rotated parent while another view samples its visuals and the clip freezes for two steps
- **THEN** the world-space target reaches physics on the intended step, the two frozen steps impart zero velocity and repeated drawing issues no movement or extra cue

#### Scenario: A visual-only producer

- **WHEN** an author binds a presentation-only clip to a physical deck
- **THEN** validation identifies the driver and platform before playback

### Requirement: Finite visual effect playback

A game SHALL be able to play a prepared composition with a placement, seed and a real or scaled clock. Each copy SHALL display from its start inclusive to its end exclusive. Completion, cancellation and teardown SHALL remove all owned output and pending starts. A seek of the game recording SHALL discard transient plays while an explicit single step advances them by one step.

#### Scenario: Cross a whole layer during a long frame

- **WHEN** one frame moves from 0.05 to 0.35 seconds across a flash at [0.10, 0.15) and dust at [0.20, 0.80)
- **THEN** the flash has expired, the dust shows its 0.15-second state and the first subsequent frame advances from that state

#### Scenario: Freeze and cancel concurrent instances

- **WHEN** the scaled clock stops, a real-time instance continues and the game cancels the scaled instance twice before its next layer
- **THEN** the scaled instance holds until cancelled, all its output disappears, its pending layer never appears and the other instance completes normally

#### Scenario: Editor step and recording seek

- **WHEN** a paused game steps once, then jumps to a different point in the recording
- **THEN** both clocks advance by the single step only once and the jump clears old transient effects including delayed layers

### Requirement: Repeatable effect sampling

With identical content, placement, overrides, seed, admission, input history and profile, a composition SHALL reproduce its sample at a given local time across display rates, silent seeks and layer isolation. Finite CPU recipes, identities and events SHALL match exactly. GPU values and images SHALL meet declared tolerances. Playback SHALL consume no simulation randomness or state and SHALL respect gameplay event identity and rollback windows.

#### Scenario: Seek to the same history-dependent pose

- **WHEN** an author plays through a trail and a death child, seeks back across their start and returns to the same time after muting another layer
- **THEN** the visible layer reproduces its particles, trails and children, the earlier sample contains no future residue and the preview emits no external callbacks, audio or game events

#### Scenario: A corrected step and two legitimate occurrences

- **WHEN** two same-key occurrences in one step start two effects and a rollback replays that step
- **THEN** the corrected run presents each original occurrence once and matches the simulation hashes and event stream of a run with visual playback disabled

#### Scenario: Scrub an attached effect

- **WHEN** an author scrubs before and after two hits while the source moves, changes scale and pauses
- **THEN** local hit positions, particle tracks and remaining tails match forward playback using the recorded transforms, clock intervals and occurrences, and a missing required interval reports an unavailable sample

### Requirement: Sustained effect ownership

A caller SHALL be able to start, hold, resume, stop emission and cancel an instance. A sustained instance SHALL run beyond a single authored cycle with bounded live work. Stopping emission SHALL suppress new births and pending starts while allowing existing output to finish within a declared tail. Cancellation, scene exit, recording jumps and shutdown SHALL retire owned resources and pending inputs exactly once.

#### Scenario: Finish a channelled effect

- **WHEN** a caster maintains a looping vortex for 30 seconds, holds and resumes it, then stops emission while a delayed burst, live sparks and ribbons remain
- **THEN** looping has bounded residency, the hold preserves the sample, the delayed burst is suppressed, the existing sparks and ribbons drain by the tail deadline and the instance returns its budget

#### Scenario: Reuse an instance slot

- **WHEN** a stopped instance is cancelled twice, its storage is reused and its former owner sends a late event
- **THEN** the old handle cannot affect the replacement, the caller can identify the retired target and the new output keeps its own seed, inputs and clocks

### Requirement: Moving effect anchors and live input

Instances SHALL accept typed parameter updates and timestamped events independently. An anchor SHALL resolve a point, live entity, bone or socket in the correct World and generation. Local impacts SHALL use the transform at contact, with a declared response to lost anchors. A batch with an invalid input SHALL leave the entire previous sample intact.

#### Scenario: Two hits on a moving shield

- **WHEN** the same shield takes two hits on different sides 0.45 seconds apart while turning, then its radius changes
- **THEN** both waves remain attached to their own local surface positions at independent ages, the radius changes for both, and a second shield sharing the asset receives neither hit

#### Scenario: Lose the blade socket

- **WHEN** a sword's owner disappears during a swing and the slot is immediately reused
- **THEN** the ribbon stops adding samples and drains in world space or cancels according to its authored policy, with no segment connecting to the replacement

#### Scenario: Apply a parameter batch

- **WHEN** a caller changes color and strength together with a vector of the wrong dimension
- **THEN** the whole update fails at the named input, neither valid value leaks into the next frame and a corrected batch takes effect together

### Requirement: Ordered input and clock history

Each instance SHALL use its chosen real or scaled presentation clock. Input order SHALL account for occurrence identity, sub-frame time scale changes, explicit holds, late delivery and single steps. Live playback SHALL bound queued work and history. Silent inspection SHALL consume captured inputs without invoking external side effects.

#### Scenario: A freeze expires during slow motion

- **WHEN** a 30 ms freeze and 60 ms of half speed start together on an unrestricted clock, and a 100 ms frame consumes 30 ms frozen, 30 ms at half speed and 40 ms at normal speed
- **THEN** an existing real-time instance advances 100 ms and a scaled instance advances 55 ms, coincident impacts stay distinct and stepping once while paused adds exactly one simulation step to each

#### Scenario: Queue a hit during an explicit hold

- **WHEN** an instance is held, two ordered hits arrive at its held time and the author previews the hold before resuming
- **THEN** the held picture stays fixed, resuming shows both impacts once at the held time in occurrence order and a duplicate delivery of either key and occurrence adds nothing

#### Scenario: Late delivery and history eviction

- **WHEN** a hit arrives after part of its lifetime and a second hit predates the retained history
- **THEN** the first samples at its elapsed age using the recorded anchor, the second reports its unavailable history or proven expiry, and neither restarts at the current position

### Requirement: Support-relative skeletal contacts

Skeletal playback SHALL fit an offset sole to a supplied support point and normal. A plant SHALL support a lock anchor, directional stride scale and a weighted release. The solver SHALL preserve bone lengths and the authored roll of the foot, carry declared auxiliary skin joints and report any unreachable remainder. Identical inputs SHALL produce identical results on a fresh sample.

#### Scenario: Longer stride onto a moving tread

- **WHEN** an actor lengthens a stride, plants on a tilted tread and its support moves as the actor turns
- **THEN** the travelling foot extends along its direction of motion, the locked sole stays at the supplied support anchor, helper joints follow the ankle and releasing the foot restores the authored pose

#### Scenario: Reach limit on a step

- **WHEN** the next tread is outside the length of the leg
- **THEN** the knee and ankle remain finite, segment lengths are preserved and the measured residual identifies the failed placement

### Requirement: Coordinated action targets

Skeletal playback SHALL match an authored action to a moving point, a local prop or a partner's sampled joint over a specified contact window. A correction MAY translate and rotate a pose root or adjust a limb while preserving the end orientation. It SHALL follow blending and root extraction, precede socket sampling and leave committed travel and animation cue ownership intact.

#### Scenario: Carry and release

- **WHEN** a held frame is retargeted to a raised handle, a grip follows a strap on the same rig, and the action fades out
- **THEN** the actual hand and its socket follow the targets on that frame, the extracted displacement is unchanged and the underlying pose returns without an accumulated offset

#### Scenario: Paired contact at a restored beat

- **WHEN** a guard and an attacker evaluate in either order, their separation changes and playback restores to the contact beat
- **THEN** the follower meets the same sampled point on its partner in both orders and the restored pose, sockets and simulation hash agree with continuous playback

#### Scenario: Broken or cyclic partners

- **WHEN** a target references another World, a recycled actor, an absent joint or a cyclic dependency
- **THEN** the solver identifies the invalid participant or unresolved target and never substitutes a different actor

### Requirement: Committed skeletal pose

Simulation sockets and contacts SHALL reflect the completed tick, including empty inputs and held poses. Playback SHALL prepare snapshot state, including edits between steps, before the first `beforeStep` hook regardless of display reads or plugin order. Inputs from that hook onward belong to the new step. On snapshot or history restore, playback SHALL sample playheads and controls after runtime resources rebuild and before gameplay reads or changes inputs.

#### Scenario: Restore a moving support

- **WHEN** a game restores a step with a planted foot after its support moved, and the support cache was registered after animation
- **THEN** the restored socket and the next step's hit and state hash match uninterrupted playback whether or not the game draws or inspects the pose before stepping

#### Scenario: Restart in response to clip completion

- **WHEN** a system restarts a clip after animation reports its end in the same step
- **THEN** the actor and any follower use the restarted pose at commit and after restore, and unaffected layers retain their display interpolation during continuous playback

### Requirement: Equipment clearance and contact inspection

A skeletal control SHALL measure signed clearance of an offset probe against a support or obstacle plane, optionally rotating a joint within a declared angular limit. The sampled pose SHALL expose each contact's identifier, joint, achieved and requested points, influence, reachability, residual and remaining penetration in model space. Inspecting a pose SHALL produce no movement, events or extra corrections.

#### Scenario: Weapon beside an obstruction

- **WHEN** a carried tool approaches a closing panel during a retreat
- **THEN** the wrist turns only as far as needed within its limit, the tool remains on the same grip, and the sample reports any depth left after correction

#### Scenario: Scrub and interrupt

- **WHEN** a preview samples a partially weighted plant, revisits an earlier frame, interrupts the action and replaces the presentation actor
- **THEN** repeated samples match the same gameplay pose at that time, report the final geometry after all constraints, and leave the replacement free of the previous actor's contacts

### Requirement: Fixed-step spatial timelines

A spatial timeline SHALL identify its scene launch, positive step rate, duration and cuts on an integer step axis. The first cut MUST start at zero. Later cuts MUST be strictly ordered and select a complete named camera. A track or clip SHALL address a stable role and property. Invalid documents SHALL identify the source file and offending field before publication.

#### Scenario: Overlapping or ambiguous edits

- **WHEN** an edit introduces duplicate cut times, an unknown camera, competing lens tracks, a fractional event step or overlapping action clips on the same binding
- **THEN** the rejected change identifies each failing path and the previous accepted sequence remains playable

#### Scenario: Versioned playback

- **WHEN** two Apps use the same asset path and an author changes the sequence for one App
- **THEN** the edited App samples the new version, the other keeps its original sample and the changed input participates in the playback content identity

### Requirement: Reusable spatial camera cuts

The active shot SHALL sample position, aim and lens on the shared timeline. A camera MAY track a live actor or prop using an authored offset. Lens controls SHALL support either focal length with vertical sensor size or vertical field of view. Depth of field SHALL support a keyed focus distance or the aim distance, aperture and blur radius. Sampling SHALL be independent of prior camera choices.

#### Scenario: Return to a tracked camera

- **WHEN** the timeline cuts to an insert, returns to a moving camera and is sampled backward and forward across the cut
- **THEN** each cut immediately selects its destination, the moving camera samples its own path at that step, and aim and focus use the selected step's subject position

#### Scenario: Correct lens units

- **WHEN** the sensor height and focal length are 24 and 12 millimetres and the camera aims at a point five metres away
- **THEN** the perspective view has a vertical angle of 90 degrees and its default focus is five metres away
- **AND** a keyed focus distance overrides that distance and a missing required subject produces a located error

### Requirement: Actor, prop and sound timing

Actor and prop paths, action spans, sound clips, subtitle references and one-shot events SHALL share the scene clock. Spans include their start and exclude their end. An absolute sample SHALL recover the clip's local position from its start, offset and rate. Only forward simulation consumes events. Seeking, inspection and skipping MUST NOT emit skipped sounds or duplicate consequences.

#### Scenario: Inspect a handoff

- **WHEN** an actor transfers a prop as a caption ends, a second action starts and a sound cue coincides with an event
- **THEN** the new action takes effect on the transfer step, the old caption has ended, and the fixed step observes the marker before the sound cue in stable declaration order
- **AND** repeated display samples of that step dispatch nothing

#### Scenario: Retimed clips meet at a cut

- **WHEN** an action ends at step 13 at 1.1× speed and a nested clip begins at source step 10 at 10× speed
- **THEN** its marker immediately before step 43 runs before the next action begins
- **AND** its marker and audio cue at step 43 stay silent, including when playback advances in multiple steps

#### Scenario: Resume or skip during a take

- **WHEN** the game restores the middle of a sequence and plays forward or completes its remaining gameplay transitions on skip
- **THEN** a replay produces the uninterrupted state and event order, a skip reaches the same playable state and pending presentation effects are released on exit

### Requirement: Layered machine event and restore identity

The animation system SHALL expose layer controls in the actor's World, keep simulation transitions and clocks restorable, and identify marker crossings by actor, layer, generation and traversal. Active events SHALL follow crossing time, layer order, track and event index. Muted layers SHALL produce no events. Default seeks SHALL be silent.

#### Scenario: Cross two loops and restore

- **WHEN** a step crosses two loops during a fade, playback reverses, pauses, swaps skins and rolls back across an interruption
- **THEN** direction filters and active-layer rules hold, the replay matches uninterrupted event order, hashes and root requests, and the visual reaction is delivered once

#### Scenario: Seek and recycle a binding

- **WHEN** a presentation actor seeks forward with synchronous marker delivery, then its model or scene is replaced
- **THEN** the completed pose is visible to each subscriber before notification, the next frame emits no duplicate and the old generation cannot control the replacement

### Requirement: Named 2D attachment frames

Sprite frames and skeletal parts SHALL expose stable named attachment frames in the displayed pose. World views and TSX portraits SHALL resolve the same outfit, frame offsets, pivot, scale, facing, visibility and local layer order.

#### Scenario: Change facing and outfit

- **WHEN** a helmet and two hand items follow a mirrored sprite through a frame pivot change and a skeletal skin switch
- **THEN** every item follows its declared point once, the portrait matches the held world pose and a missing required point names the affected item

#### Scenario: Remove and restore equipment

- **WHEN** an item is unequipped, the actor despawns, its entity slot is reused and a recording returns to the earlier pose
- **THEN** the new actor inherits no item, the old resources are released and playback restores exactly the recorded attachments

### Requirement: Imported skeletal motion fidelity

Supported skeletal animation SHALL preserve weighted deformation, animated IK, nested transforms, skins, event order and sound markers at source times. Unrepresentable behavior SHALL require a reviewed conversion with documented differences or block publication.

#### Scenario: Sample a DragonBones 5.5 action

- **WHEN** a skinned arm deforms during an IK weight change and a nested attachment emits two same-time cues at a loop boundary
- **THEN** reference samples agree at keys and intermediate poses, cue order and multiplicity survive playback and seeking stays silent
