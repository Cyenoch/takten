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

### Requirement: Repeatable one-time generation with protected authored values

One-time generation SHALL produce ordinary editable content from declared inputs, stable output keys and a seed. Repeating placement SHALL preserve existing authored values and unrelated objects by default, report conflicting keys and require an explicit reviewed replacement to overwrite occupied targets. Identical output SHALL create no duplicate or undo entry.

#### Scenario: Regenerate after a manual adjustment

- **WHEN** an author places twelve lights, adjusts one in the Inspector, adds a separate decoration and repeats the same placement
- **THEN** eleven matching lights are skipped, the edited light is reported and preserved, the decoration persists, and the operation creates no additional history.

#### Scenario: Replace selected targets only

- **WHEN** an author explicitly selects one changed target for replacement and previews and commits the batch
- **THEN** that target receives the generated values, untouched objects retain their stable references, and undo restores the manual adjustment.

#### Scenario: Repeat seeded generation across hosts

- **WHEN** a project generates the same bounded tile region with identical constraints, protected cells and seed in Editor and CLI
- **THEN** both produce identical canonical cells or matching constraint diagnostics, and an unsatisfiable plan leaves the original map intact.
