# Spec Delta

## ADDED Requirements

### Requirement: Bounded remote device traces

An explicitly enabled development session SHALL capture a bounded window of original device frames and matching replay inputs. Frame, step, build, asset revision and device generation SHALL survive delayed delivery, loss and export. Release builds SHALL exclude the capture transport and controls.

#### Scenario: Lose the connection during capture

- **WHEN** a phone disconnects while sending a spike and reconnects after the sample window wraps
- **THEN** the editor identifies gaps and expired records, retains completed evidence, bounds pending bytes and stops all collection on detach

#### Scenario: Inspect a different build

- **WHEN** a developer opens the trace against changed game code or assets
- **THEN** the original frame remains inspectable, exact replay is refused and a compatible candidate run is separately labeled
