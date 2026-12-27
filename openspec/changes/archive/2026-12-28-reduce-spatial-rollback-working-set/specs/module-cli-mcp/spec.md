# Spec Delta

## ADDED Requirements

### Requirement: Read local recordings according to their format

Local verification and inspection SHALL accept complete raw recordings according to their encoding. Project-scoped inspection SHALL enforce its advertised access and input limits. Each inspection query SHALL respect the work and result limits of its host.

#### Scenario: Check and inspect a long local recording

- **WHEN** a valid raw JSON recording larger than 16 MiB is present in the project's recordings directory
- **THEN** local `check` and `replay` verify its full history and `replay-inspect` reports its retained range

#### Scenario: Open the same file through project-scoped inspection

- **WHEN** an MCP client requests a project recording that exceeds the advertised input size
- **THEN** the tool rejects the read before loading the recording or returning a replay handle
