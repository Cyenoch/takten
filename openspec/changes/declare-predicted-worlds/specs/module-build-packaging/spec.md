# Spec Delta

## ADDED Requirements

### Requirement: Cross-target prediction compatibility evidence

The project check and build SHALL compare the declared host and client protocol on one revision. Compatibility SHALL include the mode, rules, shared physical inputs, rates, ordered layouts, quantization, event direction and reliability. Each target SHALL report its own artifact identity separately.

#### Scenario: Compare independently built participants

- **WHEN** one revision builds a headless host and Web, WeChat and Douyin clients, then replaces only a visual texture
- **THEN** matching participants agree on one wire fingerprint across both builds, while the changed output has its own artifact identity
- **AND** replacing the selected collision surface or solver bytes on only one side fails compatibility before publication

#### Scenario: Inspect the complete profile without devices

- **WHEN** an author checks a shared declaration with 60 steps and 30 snapshots per second on a machine without game devices
- **THEN** both roles report the same command, private state, component and event byte costs without opening a socket, starting a game or initializing a device

### Requirement: Located predicted world configuration failures

Project checks SHALL reject missing or conflicting roles, incompatible simulation capabilities, invalid rates, duplicate slots, excess limits, ambiguous projections and server-only imports in shared or device code. Diagnostics SHALL identify the selected revision, target, role, declaration path, offending field and expected constraint.

#### Scenario: Reject conflicts before room creation

- **WHEN** a predicted build enables rollback, deterministic replication or another synchronization plugin, omits one role or sets a host rate different from the declaration
- **THEN** CLI and MCP checks identify the incompatible role and setting and the last complete build remains available

#### Scenario: Find an oversized or ambiguous field table

- **WHEN** a declaration repeats a slot, adds a fifteenth component or a 256th event, exceeds a frame budget or exceeds 255 UTF-16 units in a handshake field
- **THEN** the check identifies the offending registration or field and reports its actual and allowed size before a connection opens

#### Scenario: Select a dedicated host for 32 players

- **WHEN** an author selects 32 remote players for dedicated replication and then requests that count for input synchronization
- **THEN** the first check accounts for the reserved host slot, the second identifies the 16-seat limit and a dedicated request for 64 remote players identifies its 63-player limit
- **AND** a transitive server import from a shared command definition fails at its importing file on both mini-game targets
