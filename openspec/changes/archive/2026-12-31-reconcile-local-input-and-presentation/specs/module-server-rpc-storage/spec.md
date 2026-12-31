# Spec Delta

## ADDED Requirements

### Requirement: Predicted input production and display time

A local command SHALL use a single normalized, quantized intent for prediction and transmission and carry the last successfully displayed remote tick and fraction associated with the action. Valid actions SHALL be eligible for feedback on the first drawable frame and transmission in the frame of commitment. Local devices, authenticated seats and actor identities SHALL remain independent.

#### Scenario: Compare slow and fast displays

- **WHEN** 30 Hz and 120 Hz clients play a 60 Hz match over 20 to 120 ms lossless round trips, including frames with two or zero simulation steps
- **THEN** the triggering command is submitted once without an extra collection interval, and a zero-step preview advances at most one collision-constrained display step
- **AND** at least 99% of eligible actions respond on the first drawable frame with p95 added feedback latency at most 2 ms relative to the same offline trace

#### Scenario: Capture a displayed instant across a failed draw

- **WHEN** the last displayed remote sample was tick 83 and a half, a later draw fails and a previewed action commits after another successful draw
- **THEN** the action carries tick 83 and fraction 128, and its normalized intent contains no raw camera, device or local layout data

### Requirement: Feedback from consumed command depth

A predicted client SHALL adjust only input production cadence from fresh post-consumption queue depth and matched timing samples. It SHALL target one to two queued steps, bound ordinary correction to one percent and sustained correction to three percent, and reset calibration on a timeline change. Display time SHALL advance monotonically within a timeline.

#### Scenario: Distinguish in-flight commands from a full queue

- **WHEN** many commands are unacknowledged but the host reports zero contiguous commands after consumption, then reports a sustained surplus
- **THEN** production first accelerates and then slows within the limits, while fixed step duration, weapon cadence, render rate and pointer gain remain independent

#### Scenario: Cross a clock wrap and suspend

- **WHEN** paired timestamps cross the 32-bit millisecond boundary, an unmatched echo follows and the client returns from suspension
- **THEN** the valid estimate remains continuous through wrap, stale feedback cannot drive the controller, and new timing must lock before the resumed view is trusted

### Requirement: One outcome per predicted action

A client SHALL merge preview, prediction and authoritative results by room incarnation, actor, control generation, originating input and action kind. Every pending action SHALL resolve as accepted, rejected, expired or cancelled. Only authoritative results SHALL establish damage, eliminations, contested inventory or final statistics.

#### Scenario: Bind preview and automatic fire

- **WHEN** an initial press is previewed, held across multiple eligible shots and acknowledged with several impacts per shot after reconciliation
- **THEN** each actual firing sequence produces one local sound and recoil, individual traces retain their pellet identities and each authoritative impact applies once

#### Scenario: Reject, delay and recover

- **WHEN** a preview is rejected, an unpredicted action is accepted, a release is confirmed after its origin step and a recovery baseline absorbs older events
- **THEN** reversible rejected effects clear, a fresh missed cue plays once, flashes older than 150 ms stay suppressed and the released object binds to its original action
- **AND** eviction of a visual key, a repeated result or a previous connection cannot replay consumed effects or revive a cancelled action
