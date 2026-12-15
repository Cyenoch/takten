# Navigation, AI & Procedural Generation

## Purpose

`@takten/navigation` owns grid and polygon routes, flow fields, links, clearance and avoidance. AI owns behavior, perception, action selection and squad coordination. Procedural generation owns seeded layouts and terrain sources. Physics and tilemap provide geometry through explicit integration points.

## Requirements

### Requirement: Incremental routes and clearance

The system SHALL route against committed map state using named areas, traversal costs, one-way links and agent radius. Respect clearance in smoothed and direct segments. Invalidate only affected routes and fields, rebuild dirty regions and publish edits at a deterministic boundary.

#### Scenario: Incremental routing and deterministic work budgets

- **WHEN** a test will route 500 agents through a modified map
- **THEN** Measure per-step expansions and new fields against configured limits. Compare served order for warm and cold caches and local repairs against full rebuilds. Validate clearance for large agents and convergence through single-cell doorways.

### Requirement: Deterministic navigation work budgets

The system SHALL meter expansions, new field creation and retries with explicit operation limits and schedule pending jobs in stable order across cache states and record actual and repeated work. The system SHALL reject or safely resolve zero-cost traversal cycles and recheck staggered steering immediately on changed goals, map edits or displacement.

#### Scenario: Incremental routing and deterministic work budgets

- **WHEN** a test will route 500 agents through a modified map
- **THEN** Measure per-step expansions and new fields against configured limits. Compare served order for warm and cold caches and local repairs against full rebuilds. Validate clearance for large agents and convergence through single-cell doorways.

### Requirement: Steering and passage clearance

The system SHALL separate desired navigation velocity from physical movement and keep stable tie-breaks in avoidance and expose acceleration, turn limits and slowing distances. Handle idle blockers and narrow passage congestion without permanent stalls.

#### Scenario: Steering and passage clearance

- **WHEN** a test will route 500 agents through a modified map
- **THEN** Measure per-step expansions and new fields against configured limits. Compare served order for warm and cold caches and local repairs against full rebuilds. Validate clearance for large agents and convergence through single-cell doorways.

### Requirement: Restorable AI and squad coordination

The system SHALL store AI state, perception memory, squad reservations and scheduling in restorable data and support interruptible reactions, patrol, navigation and animation actions. The system SHALL reject recursive behavior asset references and release reservations when owners leave and keep diagnostics read-only.

#### Scenario: Restorable AI and squad coordination

- **WHEN** a test will surround a target with a squad whose concurrent actions are capped
- **THEN** Observe the cap at every step, release a reservation when an actor is removed and recover the same suffix after rollback.

### Requirement: Reproducible seeded generation

The system SHALL derive independent seeds for layout, content and other random streams. Procedural output preserves reachability and valid boundaries. Time-sliced generation matches single-pass output given the same seed and work.

#### Scenario: Reproducible seeded generation

- **WHEN** a test will generate a corpus of seeded maps in both single-pass and time-sliced modes
- **THEN** Compare canonical output across hosts, align doors, verify goal reachability and ensure keys precede their locks. An extra loot draw leaves layout bytes unchanged.
