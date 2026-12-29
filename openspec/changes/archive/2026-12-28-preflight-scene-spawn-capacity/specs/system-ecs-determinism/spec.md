# Spec Delta

## ADDED Requirements

### Requirement: Read-only blueprint capacity check

A World SHALL check the current capacity for one new entity per supplied blueprint and each declared sparse row. The check SHALL count retired slots, reserved entities and occupied rows against the World's registered limits. It SHALL report `CAPACITY_EXCEEDED` with the limiting resource and required and available counts before allocating IDs, changing storage or running lifecycle listeners.

#### Scenario: Retired slot and a reserved ID

- **WHEN** a World has one retired slot, one ID reserved by a queued spawn and one free slot, and code checks two blueprints
- **THEN** the check reports insufficient entity capacity, the pending command still applies on flush and the one free slot remains available

#### Scenario: Registered capacity differs from the authoring definition

- **WHEN** the same sparse component is registered with different limits in two Worlds and a batch would fill one store exactly and exceed the other
- **THEN** the check succeeds in the first World and names the sparse component in the second, with the same future allocation and query results as before either check
