# Spec Delta

## ADDED Requirements

### Requirement: One field contract for authors and agents

Generated writable types, document schemas, command detail, CLI and MCP catalogs and the Inspector SHALL agree on defaults, constraints, role, visibility, debug permissions and promotion eligibility. Readable state SHALL remain discoverable with a reason for any denied operation. Preflight and commit SHALL enforce the same decisions.

#### Scenario: Compare a live state field and an editable field

- **WHEN** a user requests field detail for `Lamp.lit` and an authored range, inspects both during play and attempts edits from the CLI and MCP
- **THEN** the catalogs describe state ownership for the first and numeric constraints for the second, writable schemas accept only the authored field, and preview and commit return matching field errors for rejected values.

#### Scenario: Refresh after metadata changes

- **WHEN** only a component permission or constraint changes
- **THEN** freshness checks identify the declaring input and regenerated references, schema and a refreshed session expose the new decision together.
