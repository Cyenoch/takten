## ADDED Requirements

### Requirement: Timeline notification after dev resume

When dev resume successfully moves the App to a different step, the runtime SHALL deliver one timeline seek notification after replay, with the destination step minus the App step before restoring the recording.

#### Scenario: Resume a recording with a retained snapshot

- **GIVEN** a recording with a retained snapshot and App listeners registered before or during replay
- **WHEN** the development page resumes at the end of the recording
- **THEN** each listener observes the final App step and receives its delta from the App's step before restore.
