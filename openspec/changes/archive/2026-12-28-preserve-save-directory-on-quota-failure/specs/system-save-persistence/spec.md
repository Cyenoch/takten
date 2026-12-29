# Save and persistence

## ADDED Requirements

### Requirement: Capacity failures leave profiles writable

The store SHALL reject an oversized value with `TOO_LARGE` and preserve history. It SHALL reject an exhausted total quota with `FULL` when eligible history cannot free enough room. Repeated failed batches SHALL leave an otherwise affordable update to a saved slot possible after reopening.

#### Scenario: A batch exceeds a declared single-value limit

- **WHEN** the encoded directory or any payload chunk exceeds the limit reported by platform storage
- **THEN** the store rejects the batch before mutating storage, including either directory copy and the profile list

#### Scenario: A host reports limits only during writes

- **WHEN** the host rejects a batch before the directory commits, including on a first save or with a single readable mirrored copy
- **THEN** the next smaller save can use the available space and rejected batches do not accumulate unused reservations

#### Scenario: Reservations remain from an earlier build

- **WHEN** old empty reservations occupy space needed by a valid update
- **THEN** the store reuses that space while protecting deletion markers, salvage evidence and existing payloads

#### Scenario: A competing writer commits while a save is being prepared

- **WHEN** one store waits for a signature and another completes a write to the same profile
- **THEN** resuming the first save reports `CONFLICT` and cancelling it preserves the other store's committed state

### Requirement: Profile deletion covers interrupted payloads

Platform storage MAY provide a snapshot of its keys. The store SHALL use key enumeration for profile cleanup only where available and SHALL retain enough information for cleanup on hosts that provide only read, write and removal.

#### Scenario: A new slot was interrupted before directory publication

- **WHEN** the player deletes the profile after interruption
- **THEN** deletion removes the profile's committed and unfinished payload chunks and preserves other profiles and unrelated storage keys

#### Scenario: Profile deletion stops partway through a multi-chunk payload

- **WHEN** the directory has been cleared, deletion stops while removing chunks and the player saves a shorter value to the same slot after reopening
- **THEN** exporting and importing that save and rebuilding the directory both recover the shorter value, regardless of the host's key order

#### Scenario: A second store commits during key enumeration

- **WHEN** an unlocked store lists keys for deletion and another store commits to the profile before enumeration returns
- **THEN** deletion reports `CONFLICT` and preserves the other store's commit
