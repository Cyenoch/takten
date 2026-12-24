# Spec Delta

## ADDED Requirements

### Requirement: Deadline-based replication room pacing

Managed replication rooms SHALL schedule an integer number of fixed steps against elapsed monotonic time at the declared rate. A turn SHALL process at most three overdue steps and retain outstanding debt while eligible. Catch-up SHALL preserve each committed tick, ordered result and history sample and may coalesce replaceable state to the latest boundary.

#### Scenario: Measure one minute of sustained work

- **WHEN** a warmed room runs at 60 Hz with 30 Hz state delivery for 60 seconds under idle and admitted full load
- **THEN** each run completes 3,600 steps within one step of tolerance, with p99 scheduling error at most one interval and consecutive tick numbers
- **AND** steady state intervals are at most 50 ms at p95 and 100 ms at p99 on an uncongested link

#### Scenario: Catch up across a snapshot deadline

- **WHEN** seven steps are due, each emits a result and the room remains eligible
- **THEN** the host yields after at most three steps per turn, commits all seven in order with the same fixed duration and exposes every result and history sample
- **AND** only the newest eligible state is published per turn and the next regular deadline retains its original phase

### Requirement: Waiting room network progress

Replication network deadlines SHALL progress independently of gameplay. Waiting and suspended rooms SHALL process handshakes, control traffic and timeouts without accruing gameplay time. Once started, an eligible draining room SHALL keep its existing schedule until settlement or the drain limit.

#### Scenario: Idle before the match

- **WHEN** a valid peer answers idle probes for ten seconds in a waiting room while a second peer omits Hello
- **THEN** the first stays connected, the second expires at its five-second handshake deadline and gameplay remains at tick zero
- **AND** starting the room produces its first step after one running interval, with no waiting-time burst

#### Scenario: Drain between two scheduled turns

- **WHEN** a running room with an active seat enters drain immediately before its next deadline
- **THEN** that deadline still applies, settlement stops further steps and closing releases all pending wakes and peer callbacks

### Requirement: Observable room overload

The host SHALL report deadline error, committed rate and outstanding step debt per room. Six or more overdue steps SHALL block new room allocation. Continuous overload for one second SHALL start controlled drain. A failing room SHALL settle once and relinquish its work without advancing another room's timeline.

#### Scenario: Recover from a temporary stall

- **WHEN** one room falls six steps behind, another remains ready to run and the first catches up within one second
- **THEN** new allocation pauses during overload, the second gets a turn between catch-up batches, and capacity reopens once all rooms recover and no drain is active

#### Scenario: Sustain overload or fault one room

- **WHEN** debt stays at or above six steps for one second or a room throws during a scheduled step
- **THEN** sustained debt triggers drain with a reported cause, while a simulation failure closes the affected room with a simulation error and healthy rooms retain independent clocks
