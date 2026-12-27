# Spec Delta

## ADDED Requirements

### Requirement: One predicted world declaration for both roles

A shared `definePredictedWorld` declaration SHALL produce an immutable replication plugin, a compatibility fingerprint and typed host and client bindings. One ordered description SHALL determine command and private state layouts, projected component slots, event indices, rates, field names and encoded sizes for both roles.

#### Scenario: Compile once for a host and two clients

- **WHEN** a host and two clients use the same declaration with a 12-byte command, a 112-byte private state and two reliable events
- **THEN** all three agree on widths, field offsets, event order, rates and fingerprint, and each client can submit only commands of the declared type
- **AND** changing the command layout updates both codecs and the reported sizes from that declaration alone

#### Scenario: Exchange a changed enum with equal width

- **WHEN** one role changes the order of two equipment values or changes a quantization scale while retaining the field width
- **THEN** the fingerprints differ and the incompatible peer receives a version refusal before taking control

### Requirement: Checked fixed layouts and selected public fields

Predicted layouts SHALL encode only declared fields in fixed order, enforce representable ranges and exact lengths, and identify malformed data by field and byte offset. Public projections SHALL exclude local entity handles and private fields. The host SHALL use one priority decision for player visibility and send order. Within a priority, each recipient's continuously due actors SHALL make progress whenever their whole records can repeatedly fit after higher priorities.

#### Scenario: Rotate equally prioritized changes

- **WHEN** a visible group moves on every snapshot and only part of the group fits
- **THEN** accepted deltas rotate through all eligible actors for that recipient, including when packets share a timestamp
- **AND** a declined write preserves the waiting order, and an actor that cannot fit keeps its turn while smaller changes can use the remaining space

#### Scenario: Transfer a projected sparse component at capacity

- **WHEN** a component moves between actors and only one of their changes fits in this recipient's delta
- **THEN** the host SHALL include the release with or before the dependent addition, taking the recipient's visibility and accepted packets into account
- **AND** if only the release fits alongside higher-priority traffic, the holder's other changes SHALL retain their turn
- **AND** a declined write, a late acknowledgment or packet loss SHALL NOT free a row early

#### Scenario: Exchange several full sparse stores

- **WHEN** the old holders each need a row released by another actor
- **THEN** the host SHALL deliver a fitting exchange together or make progress through complete component removal records followed by the latest eligible changes
- **AND** peers declaring different sparse capacities SHALL fail the compatibility check before play

#### Scenario: Exchange rows on every snapshot

- **WHEN** equally prioritized actors keep moving and exchanging full sparse rows, and one complete change fits with the releases it needs
- **THEN** the oldest eligible actor SHALL receive its full turn with those releases, even if their holders come later in the projected order
- **AND** each holder appears at most once in that order and a release alone preserves its turn for pending changes

#### Scenario: Split changing dependencies across packets

- **WHEN** an actor's complete change fits only in a separate packet and its required sparse rows keep moving between eligible holders
- **THEN** the host SHALL deliver releases that let the waiting actor make progress across packets
- **AND** the host SHALL respect each holder's current visibility, priority and backpressure allowance
- **AND** a change in the priority of the next release SHALL NOT let peers of the same priority continually reclaim previously reserved rows and starve the waiting actor

#### Scenario: Use a free row after a change in release priority

- **WHEN** an actor waits for a far holder to release a row, then requests a different row held by another far actor
- **THEN** a near actor SHALL be able to use the first freed row even if the waiting actor has a higher priority
- **AND** a release excluded by connection pressure SHALL NOT reserve capacity in another store

#### Scenario: Change the requested stores during a split transfer

- **WHEN** a transfer needs releases from multiple priorities
- **THEN** every required release SHALL have an eligible source before the host reserves a release for this transfer
- **AND** a near release SHALL NOT promote a far release for another store
- **AND** while a transfer waits on the same outstanding row, other actors SHALL make progress using rows the transfer has abandoned, including after a removal sent under pressure

#### Scenario: Use independent capacity during a split transfer

- **WHEN** a transfer needs a separate release packet and another eligible change fits in that packet using an unrelated sparse store or a spare row of the same store
- **THEN** the split SHALL allow that change to progress in priority order, including when the actor first enters view
- **AND** a declined packet SHALL preserve both the prior occupancy and the waiting actors' turns

#### Scenario: Preserve accepted releases through a simulated ordered connection

- **WHEN** a simulator advertises ordered delivery over a transport that can lose or reorder datagrams
- **THEN** an accepted release SHALL reach the recipient before any subsequent addition on that connection, even under simulated loss

#### Scenario: Quantize a public position

- **WHEN** a component containing a private inventory and a local reference projects only a position of minus 1.125 metres at centimetre precision
- **THEN** a visible peer receives minus 113 centimetres and neither private value, while a hidden peer receives no position

#### Scenario: Reject invalid encodings without partial writes

- **WHEN** a developer selects a local entity handle, writes an out-of-range value after valid fields or decodes a truncated view with a nonzero buffer offset
- **THEN** registration names the illegal reference, the failed write preserves the destination, and the decode reports the first missing field and offset relative to that view

### Requirement: Declared remote motion samples

A predicted world MAY bind remote motion to selected public fields and bit masks. Sampling SHALL use the declared position, velocity, yaw, phase and ground contact for the displayed actor. An absent binding or missing required component SHALL yield no sample. Binding changes SHALL participate in compatibility checks.

#### Scenario: Sample equivalent motion in two layouts

- **WHEN** two profiles place the same motion values in differently named and ordered public fields and select different flag bits
- **THEN** each profile returns the same decoded motion from its own data and changing only a field binding or mask changes its fingerprint
- **AND** identical speed with different contact bits produces distinct grounded values

#### Scenario: Omit or invalidate a motion field

- **WHEN** a profile omits the binding or an actor loses a required component
- **THEN** sampling returns no motion until a complete bound sample is available
- **AND** a declaration selecting a private field or overlapping masks fails before binding with the offending field path

### Requirement: Predicted session binding lifetime

Each App SHALL own one matching live binding and its mutable history. A binding SHALL be complete before any session data is dispatched. Only a bound client SHALL construct the prediction model. Closing the session or releasing the binding SHALL end its callbacks and pending work exactly once.

#### Scenario: Receive a departure and return during one display frame

- **WHEN** a client accepts two successive checkpoints that remove and then reintroduce a public actor before the next render
- **THEN** checkpoint subscribers SHALL observe both in order with the corresponding installed entities, even when reconciliation uses only the final checkpoint
- **AND** only a fully installed baseline SHALL notify subscribers, before dispatch of its buffered outcomes
- **AND** cancelled subscriptions SHALL receive no later notifications

#### Scenario: Bind two rooms and an already connected client

- **WHEN** two rooms share a declaration, a client connects synchronously on subscription and the first room closes during play
- **THEN** the client handles its first packet with the correct binding, the model is created once for that client and the second room continues with its own sequence and event history

#### Scenario: Reject conflicting registration

- **WHEN** a caller binds the wrong declaration, binds twice, supplies a second visibility filter or tries to assign a predicted entity to a client
- **THEN** the caller receives a configuration error identifying the conflict and the established binding retains control
