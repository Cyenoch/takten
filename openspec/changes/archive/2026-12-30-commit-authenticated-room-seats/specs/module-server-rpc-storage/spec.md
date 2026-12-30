# Spec Delta

## ADDED Requirements

### Requirement: Pending authenticated replication seats

A managed authenticated replication upgrade SHALL consume a valid single-use ticket and reserve bounded capacity pending Hello. Only a complete, compatible Hello for the current reservation, authenticated role, room incarnation, owner, fence, seat and policy SHALL commit membership. A failed candidate SHALL release only its own reservation.

#### Scenario: Compete for the last place

- **WHEN** two identities request the final available player place and one has a pending upgrade
- **THEN** at most one reservation holds the place, neither connection counts as a player before Hello and a repeated request for the same reservation cannot consume an extra place
- **AND** a failed upgrade, disconnect or five-second Hello timeout frees that reservation and the consumed ticket cannot be reused

#### Scenario: Leave the current player connected

- **WHEN** a replacement supplies the wrong fingerprint, an invalid role, trailing Hello bytes or an expired or superseded reservation
- **THEN** the candidate is refused, the original player can continue commanding the same actor, and seat count, readiness and committed generations are preserved

#### Scenario: Recheck the authorization boundary

- **WHEN** a ban, kick, room replacement, owner change or settlement occurs between upgrade and Hello
- **THEN** the obsolete candidate cannot join or evict any player, and the same rule holds for a pending spectator

### Requirement: Atomic control handoff on peer promotion

Successful promotion SHALL publish the seat, authenticated identity, connection and control ownership together before notifying observers. Each new controller SHALL receive a fresh control generation. Only the current connection may issue commands or initiate grace. Observers SHALL distinguish first join, replacement, loss, restoration and release.

#### Scenario: Replace a peer twice

- **WHEN** a player upgrades two candidates and the newer compatible Hello succeeds before the older candidate and the original socket close
- **THEN** both host and manager identify one current player on the original seat, one replacement is reported and the earlier candidates' commands and close callbacks have no effect
- **AND** the first command from the replacement requires the new control generation and execution start

#### Scenario: Observe a role change in an open room

- **WHEN** a policy allowing spectators promotes a player to spectator and later back to a player
- **THEN** each promotion releases the preceding role exactly once and spectator traffic cannot control a character or count toward player readiness

### Requirement: Ready roster freeze

A ready-gated room SHALL count only committed current players that acknowledged the selected content. An authorized start SHALL atomically freeze the eligible roster, retire unused reservations and expose ordered occupied and vacant seats. New entrants SHALL be refused for the rest of the match. Only a fresh authorized recovery may resume a frozen player's place.

#### Scenario: Disconnect just before start

- **WHEN** two players are required and one disconnects after indicating readiness, then a stale ready arrives
- **THEN** start fails without advancing gameplay, and the returning player must confirm readiness on the new connection before an authorized start can succeed

#### Scenario: Fill a partial roster

- **WHEN** the owner starts a 32-place match with ready players on seats 1 and 32 under a policy accepting two players
- **THEN** seats 2 through 31 are offered once to game rules as vacancies, seat zero stays reserved for the host and filling vacancies creates no extra network peers
- **AND** a late Hello, an unused entry ticket issued before start, a new identity and a duplicate start cannot change the roster

#### Scenario: Enter control after placement

- **WHEN** a frozen player receives the starting view after placement and tries to command the actor before acknowledging the baseline
- **THEN** the actor receives neutral input until a valid acknowledgement and matching scheduled start authorize the first sequence

### Requirement: Single authoritative seat expiry

The room SHALL retain one grace deadline per disconnected player and check it on every recovery boundary. Reclaim requires the same authorized identity, match and seat strictly before expiry. Loss, expiry and revocation SHALL invalidate outstanding control without resetting the actor. During drain only eligible existing players may resume before settlement.

#### Scenario: Cross the grace boundary

- **WHEN** one recovery completes just before the configured deadline and another upgrade begins before its deadline but its Hello arrives exactly at expiry
- **THEN** the first recovers the existing seat and actor with fresh control while the second is refused even if a periodic cleanup has yet to run
- **AND** expiry releases ownership once, exposes the loss to game rules and leaves the frozen place unavailable to new identities

#### Scenario: Lose a player during drain

- **WHEN** a player disconnects while another keeps the draining match alive and the disconnected player returns within grace or after settlement
- **THEN** the live match accepts only the authorized return, an eliminated player receives only the result view, and settlement rejects every subsequent promotion
