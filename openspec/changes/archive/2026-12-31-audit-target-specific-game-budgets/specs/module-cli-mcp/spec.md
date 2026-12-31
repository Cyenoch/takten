# Spec Delta

## ADDED Requirements

### Requirement: Comparable target audit results

The CLI and MCP check operations SHALL use the same selected revision, target-specific inventory, stable issue codes, severity, location and measured limits as build. Summary results SHALL identify incomplete targets and expose a bounded route to file-level evidence. A failed target SHALL make the check fail without masking other targets' results.

#### Scenario: Diagnose a failing mini-game alongside a successful Web build

- **WHEN** one request checks a revision with an unknown preload, duplicate WASM or one-byte host overage on one target and a valid Web output
- **THEN** both clients identify the failed target, affected declaration or files and remedy, preserve the Web result and report any unavailable sizes explicitly
- **AND** a Web result alone cannot qualify the other targets

#### Scenario: Inspect a long inventory

- **WHEN** a caller follows the largest contributors through successive result pages while another client edits the project
- **THEN** every page either belongs to the same target and pinned revision or requests a fresh audit, and the complete inventory reconciles with the corresponding build

#### Scenario: Locate a large script and a shared download

- **WHEN** CLI and MCP check the same revision with an over-limit local script and two groups referencing one remote file
- **THEN** both expose the same ranked module evidence, measurement stage, distinct remote total and file owners through the bounded audit results
- **AND** the failed local budget remains visible even when the remote transfer is larger
