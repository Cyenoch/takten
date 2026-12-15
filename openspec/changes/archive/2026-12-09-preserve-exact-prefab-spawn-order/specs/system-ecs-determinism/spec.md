## ADDED Requirements

### Requirement: Blueprint allocation and component order

A successful blueprint spawn SHALL allocate its entity ID at the same point as `spawn` and add each component in blueprint entry order. It SHALL add extra components in override entry order after the blueprint components. An incremental construction at the same point with the same component insertion sequence and merged values SHALL produce the same entity IDs and packed component row order.

#### Scenario: Blueprint and incremental insertion from identical state

- **GIVEN** two Worlds with the same live entities and recycled slots
- **WHEN** one queues a blueprint and the other queues the equivalent spawn, component and tag commands
- **THEN** both allocate the same ID and have the same query iteration order and Arena state after flush.
