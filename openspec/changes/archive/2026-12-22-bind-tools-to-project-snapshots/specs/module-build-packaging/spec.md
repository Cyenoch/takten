# Spec Delta

## ADDED Requirements

### Requirement: Coherent build inputs for a selected project snapshot

A selected snapshot SHALL bind accepted scene, prefab and asset documents, tables, relevant source modules, configuration, generated inputs and target-specific dependencies to one build. Its result SHALL identify reproducible content and code separately from the session revision. A run handle SHALL retain that snapshot until release. A snapshot build SHALL isolate derived output from the working project.

#### Scenario: Change dependencies while building

- **WHEN** a shared prefab, CSV, asset or imported TypeScript module changes while inputs are captured
- **THEN** the result uses one coherent captured set or fails with a stale-input diagnostic naming the affected input
- **AND** a check, screenshot and fresh run cannot claim the earlier identity for mixed inputs.

#### Scenario: Keep a running inspection stable

- **WHEN** a run starts on an unsaved document and a second client changes the document and code before more frames and a picture are requested
- **THEN** the existing handle observes its original build, a fresh run observes the new input, and closing or cancelling releases temporary outputs and resources.

#### Scenario: Preserve saved release inputs

- **WHEN** a release build or frozen disk check runs while the Editor holds accepted unsaved edits
- **THEN** it reports saved inputs and follows existing freshness rules without publishing or including the unsaved edits.
