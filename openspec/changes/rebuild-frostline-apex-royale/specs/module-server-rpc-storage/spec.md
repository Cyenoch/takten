# Spec Delta

## ADDED Requirements

### Requirement: Atomic group reservation in a compatible room

A managed directory SHALL support reserving one place per distinct authorized member of a bounded group in one compatible room. It SHALL bind a request to its region, build, opaque allocation criteria, membership revision and identities. Capacity and readiness checks SHALL treat the group as indivisible before start. Each member SHALL obtain and use only their own admission.

#### Scenario: Race for the final places

- **WHEN** an authorized pair and a single applicant compete for two remaining places with the same selection criteria
- **THEN** either the pair reserves both or the single applicant leaves one available, the pair never splits across rooms, and existing commitments and pending handshakes count exactly once

#### Scenario: Retry or change a reservation

- **WHEN** identical requests arrive concurrently and a later request reuses the key with changed members, build or allocation criteria
- **THEN** identical requests share one reservation and deadline, the changed request fails and no applicant can acquire another member's credential
- **AND** duplicate, unauthenticated or already committed identities cannot consume additional places

#### Scenario: Commit only complete groups

- **WHEN** one member has joined a waiting room and another fails preparation, cancels, disconnects before freeze or reaches the reservation deadline
- **THEN** an incomplete group cannot enter the frozen roster, its waiting claims are released once on cancellation or expiry, and unrelated reservations survive
- **AND** a late handshake cannot restore cancelled capacity or eject another player

#### Scenario: Lose one connection after start

- **WHEN** the complete ready group freezes successfully and a member then loses connectivity
- **THEN** the frozen mapping survives, only that identity enters individual recovery and a stale group cancellation cannot remove any member

### Requirement: Observation and reactivation of an owned seat

An opted-in authoritative room SHALL be able to suspend actor control while retaining a frozen seat, project a permitted observation view and later activate a fresh actor life for that owner. Each transition SHALL invalidate stale input and private state. Activation SHALL require an installed baseline, a fresh control generation and an explicit start.

#### Scenario: Observe then regain control

- **WHEN** a seat enters observation, reconnects and subsequently receives a new controlled life
- **THEN** the observer receives only authorized fields, cannot command the observed actor and gains control once after installation and acknowledgement
- **AND** delayed commands, interpolated poses and actions from the previous life cannot affect the new one

#### Scenario: Resolve competing terminal transitions

- **WHEN** authorization ends, a match closes or the owner departs before activation
- **THEN** pending control is cancelled, the prior view is retired, and a late baseline or old connection cannot reactivate that seat

### Requirement: Identified subshapes in committed pose history

An authoritative room SHALL be able to record a bounded set of uniquely keyed upright capsules per actor at each committed boundary. Sampling SHALL preserve actor, life, continuity segment and subshape identity, use one server-approved instant across the set and support actors with a single shape. A failed write SHALL leave previous history intact.

#### Scenario: Distinguish shapes in motion

- **WHEN** one actor has two shapes moving by different offsets between consecutive commits and their submission order reverses
- **THEN** a half-step sample interpolates each centre and its dimensions by matching key, and the nearest intersection identifies both the actor and shape independently of submission order

#### Scenario: Lose a shape or continuity

- **WHEN** a shape disappears, the actor changes life or its segment breaks between adjacent commits
- **THEN** the sampler omits every discontinuous pair at fractional time, preserves other eligible shapes and never carries a missing shape forward
- **AND** an exact observation is available only from its own tagged boundary

#### Scenario: Exhaust and restore history

- **WHEN** a commit duplicates a shape key or exceeds the declared shape budget, then a checkpoint replaces the timeline
- **THEN** the failed commit reports its actor and cause without publishing partial history, and only the reconstructed matching prefix is available after restore
- **AND** inspection reports capacity, occupancy and bytes including shape storage
