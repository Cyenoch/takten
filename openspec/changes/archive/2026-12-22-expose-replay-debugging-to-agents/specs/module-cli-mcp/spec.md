# Spec Delta

## ADDED Requirements

### Requirement: Bounded read-only replay inspection

CLI and MCP SHALL open a reproduction against an identified project snapshot, report available steps and verification coverage, seek to an exact retained step, compare two states, query events and entity history, and release the inspection. Each request SHALL be read-only, scoped to the authenticated project and limited by step work, result size and lifetime.

#### Scenario: Inspect the same incident through two tools

- **WHEN** an agent opens a recording, seeks to 12, compares 11 with 12 for one field and closes the inspection
- **THEN** CLI and MCP return the same identities, values, range and confidence in the evidence, while a user's open game retains its cursor and pending edits.

#### Scenario: Bound and cancel a large query

- **WHEN** a request exceeds the available interval, budget or output limit, is cancelled, or uses an expired or foreign handle
- **THEN** it reports bounds, partial coverage and continuation where applicable or a specific denial, releases abandoned resources, and exposes no data from another session.

### Requirement: Verify a candidate fix against a recording

Verification SHALL distinguish exact replay from testing a different build with the same compatible recorded inputs. A candidate run SHALL require an explicit bounded assertion and report baseline and candidate identities, covered steps, first difference and assertion result. It SHALL preserve the original evidence. A failed, unevaluated or inconclusive assertion SHALL never yield a passing exit status.

#### Scenario: Verify a behavior-changing fix

- **GIVEN** the original recording reproduces an entity fault at step 37
- **WHEN** a compatible candidate changes state at 32 and meets an explicit entity-value assertion at 40 using available input through 40
- **THEN** the report preserves the original fault, identifies the first changed boundary and the passing assertion, and labels the result as candidate verification.

#### Scenario: Preserve a failing regression result

- **WHEN** exact verification diverges or the requested assertion is false, outside captured input, or blocked by an incompatible input layout
- **THEN** the structured result identifies the first failure or missing prerequisite, CLI returns nonzero, MCP returns the same outcome and the original file is unchanged.
