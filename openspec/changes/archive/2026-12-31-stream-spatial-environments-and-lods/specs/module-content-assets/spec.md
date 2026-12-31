# Spec Delta

## ADDED Requirements

### Requirement: Model load admission

Model loads SHALL wait for available concurrency without a limit on the number of queued groups. A waiting request SHALL consume neither an active load permit nor a model byte reservation.

#### Scenario: Request a large model catalog

- **WHEN** a scene and a preparation scope request overlapping sets of models that fit the byte budgets and exceed the available load permits
- **THEN** each distinct model revision loads once, at most `maxLoads` models load at a time and all retained requests complete as permits become available

#### Scenario: Change scenes and supersede queued work

- **WHEN** a scene releases its last interest in a waiting model or a newer revision supersedes a queued replacement
- **THEN** the abandoned request performs no model I/O, surviving consumers keep their shared requests and the next scene can use the released capacity

### Requirement: Scoped spatial prefetch and bounded residency

The asset service SHALL combine visible, shadow, preparation and speculative demand by source revision. It SHALL bound concurrent loads, reserved and resident bytes and uploads per frame across consumers. Each request SHALL be cancellable independently. Eviction SHALL be restricted to unreferenced resources. Reports SHALL expose demand, actual usage, reservations, peaks, refusals and release reasons.

#### Scenario: Prepare a large view over multiple transfer slices

- **WHEN** required models, including multiple uses of one source, span many upload slices
- **THEN** preparation SHALL share uploaded resources and resume pending transfers without resampling every visible actor for each slice
- **AND** it SHALL check cancellation and device ownership after yielding and refresh the view from live components before compilation

#### Scenario: Prepare after displaying a view

- **WHEN** a temporary scene prepares several slices of models on the same device as a displayed scene
- **THEN** both scenes reuse completed transfers, including those made before the temporary scene existed
- **AND** the first live frame can publish all prepared models without paying for their transfers again
- **AND** a live frame supersedes suspended preparation on the live scene while an independent temporary scene can continue

#### Scenario: Retire a scene after its presentation has been released

- **WHEN** the rollback window closes after the last presentation reader has released a source
- **THEN** the scene manager identifies outgoing and retained handles without starting transfers
- **AND** a later visit loads the mandatory base again while unused detail stays deferred

#### Scenario: Cancel one of two readers

- **WHEN** opposing cameras request the same deferred level, one turns away during decoding and a held target retains the previous version
- **THEN** the shared dependency loads once, the remaining request completes, the held reader retains its version and removing the final consumer releases each owned resource once after outstanding reads retire

#### Scenario: Leave before completion

- **WHEN** the last requester cancels, exits its scene or closes its scope while a package, image or upload is pending
- **THEN** queued work stops, cancellable work is interrupted and any late completion releases its resources without publishing, reviving an owner or disturbing an independent request

#### Scenario: Fill the budget during refinement

- **WHEN** two views, a preparation set and speculative neighbors compete under a constrained profile, including one payload larger than the frame upload allowance
- **THEN** required coverage takes precedence, shared storage counts once and the recorded high-water marks including temporary and retiring versions stay within the configured limits
- **AND** the large transfer spans bounded submissions or reports its required and available capacity, and a refused refinement can proceed after capacity returns

### Requirement: Atomic spatial representation publication

A level or replacement SHALL become selectable at a presentation boundary only with its complete, compatible dependency set and current device resources. While data is missing or rejected, each affected view SHALL retain valid coverage from a previous complete selection or a declared resident base. Missing mandatory coverage SHALL prevent initial publication with a located error.

#### Scenario: Deliver connected levels out of order

- **WHEN** geometry arrives before a required texture and the connecting terrain edge, and a replacement overtakes the request but fails validation
- **THEN** live views retain complete surfaces without a gap, partial material or duplicate geometry, the failure identifies the affected version and the late request cannot replace it
- **AND** the next successful revision becomes eligible for all refreshing views together while a held view keeps its published sample

#### Scenario: Recreate the device during a swap

- **WHEN** a graphics device is replaced while an upload is pending and a newer complete source is available
- **THEN** old device work cannot publish, the first recovered picture uses compatible resources from the current revision or reports unavailable coverage, and simulation continues independently

#### Scenario: Reject an incomplete base

- **WHEN** a required base fails decoding or its smallest complete representation exceeds the available budget
- **THEN** initial readiness fails with the group, dependency and cause or required and available bytes, and any earlier valid presentation remains usable

#### Scenario: An editor vetoes a staged first load

- **WHEN** a tool withdraws a candidate at the publication boundary and its cancellation callback throws
- **THEN** the registry releases the candidate, records the failure and settles waiting readers with the asset path and cause
- **AND** if the callback started a newer load or installed a value synchronously, the waiting readers follow that successor and the cleanup error cannot replace it
