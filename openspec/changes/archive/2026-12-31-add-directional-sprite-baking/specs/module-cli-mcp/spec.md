# Spec Delta

## ADDED Requirements

### Requirement: Guarded directional bake requests

The CLI, MCP and editor SHALL resolve one selected disk or live revision for the subject, attachments, actions and bake settings. They SHALL agree on frame identity and output. A caller SHALL be able to inspect a single frame, request bounded ranges and publish a reviewed set. Results SHALL identify coverage, incomplete work, cost and a regeneration route.

#### Scenario: Inspect and then publish across clients

- **WHEN** a caller previews a direction in a live session and another client exports the same candidate
- **THEN** that frame has the same logical bounds, timing and pixel digest in the export
- **AND** changing an attachment or source after preview rejects the stale export with the affected input

#### Scenario: Cancel or exceed a resource limit

- **WHEN** a batch is interrupted or would exceed its configured work or output budget
- **THEN** the response identifies the stage and unchecked range, releases its temporary resources and keeps the last accepted set available

### Requirement: Contact drift evidence

Each confirmed interval SHALL report coverage, support-relative travel in the ground plane, height, projected displacement before rounding, and peak magnitude with its sample time. A suggestion SHALL separate steady travel error from an isolated departure and preserve the raw measurements. Ambiguous evidence SHALL identify why a suggestion was withheld.

#### Scenario: Isolate a transient pose error

- **WHEN** one sample moves forward and returns during an otherwise stationary ten-sample plant
- **THEN** the report locates the anomalous sample and preserves the correct travel per cycle
- **AND** the measured peak remains visible after estimating the trend

#### Scenario: Distinguish travel from a viewing angle

- **WHEN** a planted foot drifts along the camera axis or is temporarily occluded
- **THEN** the support-plane report retains the measured travel even if its projected displacement vanishes or visible pixels are unavailable

#### Scenario: Insufficient evidence

- **WHEN** a plant contains only two observations or a collision interrupts steady travel
- **THEN** the caller receives measured samples, the affected interval and the reason a stride suggestion is unavailable
