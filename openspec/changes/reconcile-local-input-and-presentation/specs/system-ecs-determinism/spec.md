# Spec Delta

## ADDED Requirements

### Requirement: Bounded local command reconciliation

An input-authoritative client SHALL reconcile from the latest validated local checkpoint at a safe boundary. It SHALL apply all newer state even with the same consumed input number and silently replay only the contiguous unconfirmed suffix for the current controller. Catch-up SHALL expose a complete corrected state or request a fresh baseline.

#### Scenario: Advance authority without consuming more input

- **WHEN** several snapshots arrive in one frame and the last two confirm the same sequence but the newer one reports damage or death
- **THEN** ordered updates and events survive, the latest local state wins, and at most one correction starts from that state before new input
- **AND** a substituted command covered by the checkpoint contributes no repeated action

#### Scenario: Cross replay limits

- **WHEN** a correction has 16, 17, 32 or 33 unconfirmed commands, a missing sequence or an obsolete control generation
- **THEN** up to 16 replay synchronously, 17 through 32 stage at most eight older steps per frame, and longer or incomplete current histories request a new baseline
- **AND** three consecutive frames that fail to close the gap trigger recovery, stale generations cannot publish and no partial result replaces the displayed state

#### Scenario: Retire catch-up time with its controller

- **WHEN** the steps due this frame would exceed 32 unconfirmed commands or a step hook requests a fresh control baseline
- **THEN** the frame reports only steps already executed, and the old control phase discards its remaining time
- **AND** the next controller can execute its first fixed step as soon as one step of time arrives

#### Scenario: Replay without side effects

- **WHEN** a suffix includes a buffered action, a held trigger and a delayed release
- **THEN** its local state matches a single run from the checkpoint, with no extra device polls, outgoing commands, world steps, persistent writes, audio, haptics or simulation events

### Requirement: Shared local spatial correction

Spatial correction SHALL affect a single displayed pose per local actor and frame. The simulation, aim rules and hit queries SHALL use uncorrected state. Small corrections SHALL decay with real display time and respect static obstruction. Discontinuities SHALL reset the affected visual history.

#### Scenario: Correct twice before a previous offset decays

- **WHEN** a moving player receives two position corrections 20 ms apart while the camera and an attachment track the same actor
- **THEN** the second starts from the current displayed position, every dependent samples the same corrected root once and the residual decays without altering the simulation hash

#### Scenario: Cross a wall or replace the actor

- **WHEN** a residual points through static cover, a correction exceeds 1.5 metres or the actor jumps discontinuously, dies, respawns or changes identity
- **THEN** an obstructed offset stops at cover and each discontinuity snaps the affected root, descendants and camera to the new pose without dragging an unrelated visual
