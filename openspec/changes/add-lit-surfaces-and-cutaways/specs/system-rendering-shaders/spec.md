# Spec Delta — B3–B4 · REQ-001, REQ-003, PERF-004, PERF-005

## ADDED Requirements

### Requirement: Spatial material program inputs

Spatial materials SHALL declare lighting, map, normal and view reads. Lit results SHALL supply surface channels before common lighting, shadow, fog and exposure. A color reader SHALL sample only a completed background stage. Material changes SHALL follow their owning entity, slot and generation.

#### Scenario: Read the writing attachment

- **WHEN** an opaque program reaches its own color through a helper or an unsupported required material variant
- **THEN** preparation identifies the source and failed dependency or limit before publication, while eligible transparent readers share the frozen background

#### Scenario: Rebind a shield

- **WHEN** a billboard or mesh changes its program during a timed effect and its previous owner is recycled
- **THEN** the new binding receives its own map, time and inputs and the old writer cannot affect the replacement

### Requirement: Spatial blend and submission order

Surfaces, billboards, particle materials and spatial effects SHALL support normal, add, multiply, screen, erase and subtract with straight or premultiplied sources. Blending SHALL use linear premultiplied values and preserve view isolation. Transparent draws SHALL depth-test without depth writes and batch only compatible contiguous spans of the globally sorted view. Masked fragments passing cutoff SHALL write depth.

#### Scenario: Compare both source encodings

- **WHEN** each mode draws over opaque and translucent destinations with premultiplied channels S and D and coverage a and b
- **THEN** normal gives S+D(1−a), add S+D, multiply S·D+S(1−b)+D(1−a), screen S+D−S·D, erase D(1−a) and subtract max(D−S,0) within target quantization
- **AND** alpha is b(1−a) for erase and a+b(1−a) otherwise, both encodings agree and erase leaves other views intact

#### Scenario: Interleave glass and sparks

- **WHEN** 98 overlapping transparent objects alternate two materials between masked and additive draws under opposite cameras
- **THEN** each capture and contributing pick matches individual depth-sorted draws with stable identity ties, and the report distinguishes instances, submissions and reasons for splitting

#### Scenario: Unsupported translucent target equation

- **WHEN** a selected blend needs destination data unavailable through fixed blending
- **THEN** the graph supplies a valid completed destination or reports the unsupported material and profile before publication
