# Spec Delta

## ADDED Requirements

### Requirement: Negotiated authoritative input replication

Only peers that complete the matching predicted handshake SHALL exchange bounded binary input, snapshot and control frames on one ordered connection. Authority over entities SHALL stay with the host. Each message SHALL be validated in full against the current role, room, generation, phase and declared layout before it changes observable state.

#### Scenario: Exchange both reference frames

- **WHEN** a player sends the 55-byte command fixture and the host replies with the 189-byte delta fixture
- **THEN** the host reads sequence one for generation seven at view tick 8.5, and the client reads tick 12, input ACK one, self ID 11 and a public position of minus 1.13 metres on X for ID 12
- **AND** the opposite encoders reproduce the exact bytes including the 28-byte timing and delivery prefix

#### Scenario: Reject damage in the last record

- **WHEN** a message with a valid acknowledgment and an early removal ends with a truncated record, unknown bit, invalid enum, non-finite value or trailing byte
- **THEN** the peer receives a protocol failure and no acknowledgment, entity, private state, timing sample, outcome or input from that message takes effect

#### Scenario: Enforce sender rights

- **WHEN** a player submits entity state or an outcome, a spectator submits input or a replaced connection sends a previously valid control
- **THEN** none can affect the controlling seat or the authoritative World
- **AND** separate ordinary sessions can still transfer ownership, settle claims and serve filtered spectator views

### Requirement: Sequenced player input and control messages

The host SHALL schedule the first sequence of each control generation after readiness and installation of its baseline. Each input batch SHALL carry one to six consecutive commands with their original display samples. A seat SHALL retain at most 64 commands and admit at most eight positions from its next expected sequence. Transport receipts SHALL be independent of step consumption.

#### Scenario: Establish the consumption boundary

- **WHEN** a loaded player sends ready, receives the placement baseline, acknowledges its tick and receives start
- **THEN** each control occupies 37 bytes, sequence one maps to the announced tick and input before that tick cannot advance the simulation acknowledgment
- **AND** a forged start, premature acknowledgment or previous-generation ready cannot arm the player

#### Scenario: Overlap input from consecutive frames

- **WHEN** the reference client sends three records, repeats the last two with two new ones and then sends six records
- **THEN** the messages occupy 89, 106 and 140 bytes, repeated bytes retain their original aim, each sequence runs at most once and a new action edge leaves in its sampling frame

#### Scenario: Distinguish an invalid repeat from a late input

- **WHEN** a retained command repeats with changed bytes, an input arrives for a substituted slot or a command exceeds the future window
- **THEN** the conflicting sender is isolated, the late input receives the previous disposition and the out-of-window command requests recovery without growing the queue

### Requirement: Recipient-specific committed snapshots

A player SHALL receive its complete private checkpoint and a bounded set of visible absolute changes by network identity. Public records SHALL express presence, removal, entry and jump independently of earlier byte differences. Delivery SHALL track accepted packets and component versions per recipient. Ordinary snapshots SHALL target 1,232 bytes and never exceed 2,048 bytes.

#### Scenario: See damage without another input

- **WHEN** the next committed tick changes health while the input acknowledgment stays equal
- **THEN** the newer 112-byte private block replaces the player's earlier values, the player's own motion appears once, and other recipients receive only authorized public fields

#### Scenario: Leave, return and move discontinuously

- **WHEN** a known actor leaves visibility, re-enters before the removal is acknowledged and then jumps to the same numeric position
- **THEN** the peer receives a five-byte removal, a complete entry under the same living ID and a forced pose with reset history
- **AND** a late acknowledgment from before re-entry cannot suppress current fields or restore a destroyed entity

#### Scenario: Defer a record at capacity

- **WHEN** including another record would exceed the hard limit or the transport declines the packet
- **THEN** no partial record is sent, the omitted version remains due and an unaccepted packet supplies no delivery credit

### Requirement: Complete predicted baseline installation

An initial, reset or recovery view SHALL contain one tick, control generation, private checkpoint, event watermark and complete visible set. The receiver SHALL install it once after validating all parts. Limit each part to 4 KiB and the series to eight parts, 32 KiB and one second. A failed series SHALL preserve the last complete view and keep input disarmed.

#### Scenario: Install a multi-part view while play continues

- **WHEN** an actor changes after the first part is frozen, a later outcome arrives and the final part validates
- **THEN** all prior absences and new identities become visible together, old input and sample history are cleared, later outcomes are released in order and the next delta contains the newer change
- **AND** only the installed tick receives baselineApplied, including when one part carries both boundary flags

#### Scenario: Reject an incomplete replacement

- **WHEN** the series repeats an ID, mixes ticks, has an unmatched tail, requires a ninth part, exceeds either byte budget or times out
- **THEN** the receiver cannot publish a partial view or acknowledge installation and the failure identifies the conflicting boundary or capacity

### Requirement: Ordered recipient outcomes and bounded recovery

The host SHALL assign contiguous reliable event numbers after filtering each recipient's outcomes and send them before related state. Each actionable input SHALL reach a terminal disposition. A normal snapshot watermark SHALL preserve pending delivery. Only a complete baseline SHALL absorb historical presentation through its watermark.

#### Scenario: Filter a shot and settle its action once

- **WHEN** an accepted shot produces several impacts, one observer can hear only a cue and a delayed action is rejected
- **THEN** each recipient's sequence has no hidden gaps, the cue discloses no shooter identity or exact position, and the player receives one disposition per action under its original key
- **AND** applying state or replaying a previously handled outcome causes no double damage or repeat presentation

#### Scenario: Bound a stalled receiver

- **WHEN** a reliable message would exceed 2 KiB, queued outcomes would exceed 128 entries or 16 KiB, or inbound work would exceed 64 frames or 64 KiB
- **THEN** the sender splits only between complete events, a full reliable queue ends that connection and inbound overflow requires a fresh view
- **AND** recovery presents the authoritative result and does not replay effects already covered by the baseline
