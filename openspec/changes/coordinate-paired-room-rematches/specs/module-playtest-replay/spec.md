# Spec Delta

## ADDED Requirements

### Requirement: Per-player settlement in a paired playtest

A paired Web playtest SHALL accept a game's explicit settlement for the current player and room incarnation before or after transport closure. It SHALL preserve both views, allow only the focused view to operate its results and lobby, and treat an unexpected live disconnect as recovery.

#### Scenario: One participant finishes first

- **WHEN** A finishes, returns and requests a rematch while B continues playing
- **THEN** A can operate the lobby, B keeps the same live seat and continues advancing, and A waits for B before requesting a new match
- **AND** focus changes release held inputs and prevent input in the unfocused view

#### Scenario: The room closes before results arrive

- **WHEN** both sockets close, recovery is refused and the game retrieves the players' results
- **THEN** both result screens remain mounted and responsive under focus, including when a terminal baseline grants no further control

#### Scenario: Lose a live connection

- **WHEN** a participant loses a connection without settlement, including in a later round
- **THEN** gameplay input is suspended until ordinary recovery restores that player in the same room and seat through a new baseline and control mapping

#### Scenario: A pending assignment closes before control starts

- **WHEN** a focused player is still in the lobby and the pending room connection opens or closes before that round's first control mapping
- **THEN** the player can still operate the lobby and held actions are released before gameplay starts
- **AND** a replacement connection during live recovery keeps gameplay input suspended until control resumes

#### Scenario: Release a provisional seat

- **WHEN** the game confirms a reservation was cancelled or rejected before either player has installed a baseline or settled
- **THEN** the host releases only the matching provisional connection and seat, preserves both authenticated players and keeps the current round and documents
- **AND** either player can queue again and use a seat the server has reassigned, including in the same room incarnation

#### Scenario: Withdraw during the initial handshake

- **WHEN** the game confirms cancellation of a ticket before its socket opens in the view
- **THEN** both views stay mounted and the host retires that connection attempt, including any provisional bridge already registered for it
- **AND** a delayed upgrade for that attempt cannot take a seat or close a newer connection
- **AND** a current upgrade with invalid admission evidence or an invalid negotiated protocol still fails the pair

#### Scenario: Protect a live or unconfirmed seat

- **WHEN** a connection closes without confirmation, or a cancellation names an obsolete connection, the wrong room incarnation or a round that has already installed a baseline
- **THEN** the host preserves the original seat and all checks on admission and recovery

### Requirement: Joint admission to a subsequent paired round

The host SHALL release both rematch requests together only after both players consent to the same game-supplied pool and both previous bridges close. A new round SHALL preserve the authenticated player of each view, require a fresh common room incarnation, distinct seats and the negotiated protocol, and reject stale activity.

#### Scenario: Resolve incompatible choices

- **WHEN** both views request a rematch with different pool keys
- **THEN** both requests return `mismatch`, both players return to settled and the round stays open without issuing a grant
- **AND** the players can choose again and receive `ready` for a shared pool after both sockets close

#### Scenario: Withdraw and renew consent

- **WHEN** one player withdraws a pending request before the other joins
- **THEN** both stay out of matchmaking until the first consents again and both previous bridges close
- **AND** both enter the same next room without reloading either view
- **AND** a late withdrawal, vote or decision from an earlier request cannot complete or withdraw a newer one

#### Scenario: Validate new admissions

- **WHEN** the new room assigns different seats or reuses a room name with a fresh incarnation
- **THEN** each player becomes playable only after its own baseline and control handoff
- **AND** a changed subject, reused incarnation, divergent room, duplicate seat or protocol mismatch fails the pair

#### Scenario: Ignore expired activity

- **WHEN** an old report, cancellation, disconnect request or socket completion arrives after a round or backend transition
- **THEN** it cannot change readiness, subject, input ownership or admission in the current round
