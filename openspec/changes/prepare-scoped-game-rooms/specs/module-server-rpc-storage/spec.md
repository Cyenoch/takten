# Spec Delta

## ADDED Requirements

### Requirement: Prepared room publication

A managed replication room SHALL accept one scoped game preparation or one synchronous builder. Creation SHALL reserve capacity and publish one waiting room only after its App, simulation inputs, host and bindings are ready. Players SHALL encounter the prepared scene on the first scheduled step.

#### Scenario: Wait for the last binding

- **WHEN** a game has entered its layout and its host binding is still waiting for a dependency
- **THEN** the reservation counts against capacity, the room is absent from active listings, tickets and upgrades are refused and the simulation has completed zero steps
- **AND** after binding succeeds the published room uses the same App, host, seed and configured rate, and starting it advances that App once per scheduled step

#### Scenario: Select one preparation path

- **WHEN** configuration supplies both preparation paths, omits both or selects scoped scene preparation for a rollback room
- **THEN** configuration fails before creating a room and identifies the conflicting or missing option
- **AND** a builder-only game still starts through its selected host mode

### Requirement: Isolated room startup and teardown

Each prepared room SHALL own its platform, mutable game and solver state, subscriptions, loop and transport through shutdown. Failed preparation SHALL identify the room, stage and failed input safely. Cancellation and drain SHALL retire partial work, release capacity and prevent late completion from publishing a room.

#### Scenario: Share compiled inputs across two rooms

- **WHEN** two rooms use the same compiled layout with distinct seeds and independently advance, then one closes
- **THEN** each room follows its isolated input trace, the survivor continues with independent time and queries, and the closed room receives no further steps or network callbacks

#### Scenario: Fail before publication and retry

- **WHEN** platform acquisition, game build, scene load or host binding fails separately after a reservation
- **THEN** creation reports the matching stage, no ticket or live room escapes, acquired resources close once and a fresh creation can reuse the name and capacity with a fresh identity

#### Scenario: Drain while preparation is suspended

- **WHEN** the caller cancels or the host begins draining during an outstanding load or binding
- **THEN** shutdown waits for cleanup, a late completion cannot replace an active room, and live room, transport and native resource counts return to their prior levels
