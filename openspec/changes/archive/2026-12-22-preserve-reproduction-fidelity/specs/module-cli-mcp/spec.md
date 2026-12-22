# Spec Delta

## ADDED Requirements

### Requirement: Reproduction verdict parity

CLI and Editor SHALL use the same launch interpretation and verification result for the same artifact, project inputs, host and checked range. Results SHALL distinguish verified coverage, invalid input, incompatibility, incomplete evidence, reproduced faults and first observed simulation divergence. A mismatch before simulation SHALL identify the setup field. A plain replay SHALL succeed only for complete agreement over the requested range.

#### Scenario: Compare launch and target selection

- **WHEN** the CLI and Editor verify a normal title recording, an explicitly requested room recording and an edited recording with a web-specific module
- **THEN** both use the matching target and agree on the initial state, covered range, final hash and result for each.

#### Scenario: Distinguish setup mismatch and simulation divergence

- **WHEN** verification receives an incompatible layout, a changed first state or an altered input producing a mismatch at step 23
- **THEN** the first case reports the incompatible layout before execution, the second names the initial boundary and the third reports 23 with expected and actual evidence
- **AND** machine output and exit status indicate failure without presenting setup as a negative simulation step.

#### Scenario: Keep previous recording formats usable

- **WHEN** an existing raw recording, problem report or version 1 reproduction is opened through its supported route
- **THEN** compatible evidence remains playable, legacy requested-scene intent is honored, and missing proof for a legacy edit is disclosed instead of declaring a verified match.
