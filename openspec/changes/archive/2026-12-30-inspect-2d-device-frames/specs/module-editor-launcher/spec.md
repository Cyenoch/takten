# Spec Delta

## ADDED Requirements

### Requirement: Device frame attribution in the editor

A selected host frame SHALL link to measured systems, corrections, passes, batch splits and first-use uploads, carrying source and lifetime identities where available. Replaying a frame SHALL keep the device observation distinct from local measurements.

#### Scenario: Locate an expensive upload

- **WHEN** a texture first appears in a split batch and its entity slot is later reused
- **THEN** the selected trace opens the original resource revision, batch reason and recorded actor, with the corresponding replay step and no link to the replacement entity

#### Scenario: Observe unavailable timing

- **WHEN** a GPU result is missing, invalid or arrives after device recreation
- **THEN** the inspector keeps CPU observations and shows the reason for unavailable GPU time without attributing a stale result to the new frame
