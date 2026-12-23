# Spec Delta

## ADDED Requirements

### Requirement: Model clips in the shared animation system

Ordinary animation players and state machines SHALL be able to play supplied and authored skeletal actions with speed, hold, looping, phase-aware blending, transition priorities, crossfades, interruption, joint masks and additive or overriding one-shots. A model instance SHALL have one effective pose driver. Missing channels SHALL resolve consistently against the rest or underlying layer pose.

#### Scenario: Run and strike

- **WHEN** an actor blends from walk to run and an upper-body swing and additive recoil overlap the transition
- **THEN** the legs follow the gait, the selected joints combine all active contributions in stable order, and each completed layer releases its influence without a pose jump

#### Scenario: Competing playback owners

- **WHEN** a placement assigns both direct playback and a controller to write the same model pose
- **THEN** the error identifies the entity and the two owners before advancing either path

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
