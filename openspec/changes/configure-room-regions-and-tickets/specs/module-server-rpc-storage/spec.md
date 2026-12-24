# Spec Delta

## ADDED Requirements

### Requirement: Typed regional room discovery and admission

The portable room directory SHALL discover only configured regional routes and expose typed match and resume requests through the platform HTTP contract. Selection SHALL stay within the chosen region and bound owner. The server SHALL authenticate the player, enforce room and build eligibility and authorize results per match and player.

#### Scenario: Select an unavailable region

- **WHEN** a client with only the cn configuration requests global, receives a foreign discovery route or encounters a full or draining region
- **THEN** it reports the corresponding denial or availability state without following an unlisted address, submitting a foreign credential or falling back across regions

#### Scenario: Match twice under concurrent load

- **WHEN** two calls share the authenticated player, region, request ID and build while competing for the last position
- **THEN** they resolve to one reservation and fresh single-use tickets, total capacity is respected and changing the build under that request ID fails
- **AND** cancellation, an unclaimed 30-second expiry, failed creation or roster lock releases each uncommitted place once

#### Scenario: Resume or retrieve a closed result

- **WHEN** the original player resumes within grace during drain and another player requests the same seat or result
- **THEN** only the authorized player can return to the same incarnation and read that player's result, and a closed or expired seat reports closure
- **AND** a lost terminal response can be recovered from the player's persisted result after the room closes

### Requirement: Exact regional ticket and socket binding

Regional room tickets SHALL expire within their authorization window and be single-use, bound to the authenticated subject, role, region, room instance, incarnation, match, fence and owner generation. Public room URLs SHALL use the configured origin and exact room path. The server SHALL accept credentials only through the designated ticket subprotocol and select only `takten.v1`.

#### Scenario: Preserve large owner and fence identities

- **WHEN** a real ticket response carries the decimal string `18446744073709551615` in both 64-bit fields
- **THEN** both values reach the client as exact integers and re-encode identically
- **AND** a numeric value, zero, leading zero, sign, whitespace, fraction, exponent or overflow fails at the named field before a socket opens

#### Scenario: Refuse invalid targets and credentials

- **WHEN** an admission names the wrong region, path, room, incarnation, epoch or owner, or presents an expired, unbound, reused or query-string ticket
- **THEN** the connection cannot acquire a seat and the active player retains control
- **AND** an ordinary HTTP request consumes no ticket and a failed actual upgrade releases its pending seat and requires a new ticket

#### Scenario: Verify transport negotiation

- **WHEN** Web, WeChat and Douyin open an allowed room with one ticket protocol and `takten.v1`
- **THEN** each verified host observes only `takten.v1` selected, and an ambiguous offer, unapproved origin or missing required negotiation fails before play
- **AND** diagnostics omit ticket material, authorization, cookies and raw protocol headers

### Requirement: A single regional recovery deadline

Connection attempts SHALL share one cancellable budget through ticket acquisition, Upgrade, Hello and baseline installation. Failures SHALL identify the stage and safe reason. Attempts SHALL respect the remaining grace and server delay. A candidate SHALL preserve the active connection until valid promotion and require a fresh baseline before restoring control.

#### Scenario: Lose the link and receive conflicting responses

- **WHEN** concurrent recovery triggers receive a 401, then 429 or 503 with a retry delay and finally a valid response
- **THEN** one refresh and one sequence of attempts run inside the same deadline, a valid Welcome enters loading and the matching installed baseline and start restore control

#### Scenario: Terminate stale work

- **WHEN** a 403, 409 or 410 is returned, grace expires, the player leaves or a new region is selected while a ticket is in flight
- **THEN** the appropriate permanent outcome or interruption ends that operation, releases pending transports and prevents a delayed result from reopening the old room
