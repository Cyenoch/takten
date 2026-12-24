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

Predicted layouts SHALL encode only declared fields in fixed order, enforce representable ranges and exact lengths, and identify malformed data by field and byte offset. Public projections SHALL exclude local entity handles and private fields. The host SHALL use one priority decision for player visibility and send order.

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

#### Scenario: Bind two rooms and an already connected client

- **WHEN** two rooms share a declaration, a client connects synchronously on subscription and the first room closes during play
- **THEN** the client handles its first packet with the correct binding, the model is created once for that client and the second room continues with its own sequence and event history

#### Scenario: Reject conflicting registration

- **WHEN** a caller binds the wrong declaration, binds twice, supplies a second visibility filter or tries to assign a predicted entity to a client
- **THEN** the caller receives a configuration error identifying the conflict and the established binding retains control
