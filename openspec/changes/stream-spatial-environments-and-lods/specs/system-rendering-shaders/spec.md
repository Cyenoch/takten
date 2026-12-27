# Spec Delta

## ADDED Requirements

### Requirement: Declared variant readiness on the active devices

A public scoped operation SHALL prepare a named set of model, material, particle and sound variants without displaying them. Completion SHALL require every selected dependency and executable path on the current devices. Evidence SHALL identify the set, variant, profile, revision, device generation and outcome. Cancellation, invalidation and failure SHALL be distinguishable from success.

#### Scenario: Prepare before any occurrence is visible

- **WHEN** a project requests an unseen model with two material variants, a shadow pass, a particle program and alternate sounds before the first spatial view exists
- **THEN** completed work identifies each prepared path on the actual outputs, pending work prevents readiness and preparation adds no visible frame, live entity, particle birth, audible voice or simulation step
- **AND** file availability, offline validation and an empty current view cannot certify the set

#### Scenario: Share and interrupt a preparation

- **WHEN** two scopes request overlapping variants, one cancels mid-link and a required pass of the other fails
- **THEN** cancellation detaches one consumer, the survivor receives the failing backend, set, variant and source or pass, neither reports complete readiness and a later valid request can reuse still-owned work

#### Scenario: Invalidate a completed set

- **WHEN** a required source changes, the selected pipeline configuration changes, a prepared allocation is reclaimed, a device is replaced or the owning scope closes
- **THEN** the affected evidence immediately reports its invalidation reason, delayed results cannot restore it and a fresh request qualifies the current versions while unrelated valid sets remain usable

### Requirement: First use of prepared spatial variants

The first normal use of a still-ready variant SHALL reuse its prepared resources with zero blocking shader compilation, program linking, pipeline creation, asset upload or sound decoding. Device evidence SHALL distinguish preparation, first use and repeated use, including stalls and unavailable measurements. A backend unable to establish readiness SHALL identify the missing guarantee.

#### Scenario: Reveal every declared path

- **WHEN** a cold run prepares the set and first uses each declared variant through ordinary rendering, shadow, picking, particle and sound operations
- **THEN** backend traces record zero first-use compile, link, pipeline creation, blocking resource transfer and decode events for the set, including after requalification on a replacement device
- **AND** first-use intervals appear in frame statistics with the selected profile and actual work, and a separate cold control detects deferred work

#### Scenario: Change one material permutation

- **WHEN** a renderer prepares a single-sample masked variant and a later draw requests an undeclared blend or sample count
- **THEN** the earlier evidence covers only the declared combination, the new path reports its missing preparation and a new request can qualify it independently

### Requirement: Coherent environment parameters and cost evidence

A spatial pass SHALL use one committed set of range, atmosphere, lighting and terrain inputs per view. Environment updates SHALL reuse the existing typed bindings. Diagnostics SHALL attribute tested and rejected chunks, selected levels, visible instances, shadow work, light limits and physical submissions to the originating view and pass.

#### Scenario: Update several environment fields together

- **WHEN** two cameras share a program and one updates 22 scalar inputs together 10,000 times after warmup, then repeats the final values
- **THEN** the selected camera observes each complete update, the other camera keeps its own values, the parameter writer allocates zero new arrays or objects during the measured updates and the idle commit uploads zero bytes

#### Scenario: Composite a transparent surface at the horizon

- **WHEN** a spatial program reads `horizonVisibility` in perspectives or orthographic views with different horizon intervals
- **THEN** the input SHALL be one before the interval, decline with inverse smoothstep of forward view depth and reach zero at the end
- **AND** a view without a range SHALL supply one, including after a bounded view used the same program
- **AND** the input alone SHALL require neither a scene texture nor an additional pass

#### Scenario: Reconcile optimized and uncapped draws

- **WHEN** the same recorded views run with interior culling and grouping enabled and then with those optimizations disabled at identical levels, resolution, lighting and coverage
- **THEN** color agrees within target quantization, depth coverage and contributing pick identities agree and recorded color and shadow draws, instances and triangles reconcile with device submissions
- **AND** the low profile adds no full-screen volume pass for horizon fog and unavailable counters carry a reason
