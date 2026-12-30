# Spec Delta — G2 · REQ-032, BUG-008, PERF-009

## ADDED Requirements

### Requirement: Retained HUD vector rendering

Authors SHALL be able to draw arcs, sectors, dashed strokes, filled paths with nonzero or even-odd winding, polylines and fitted stroke icons. Positive sweep SHALL run clockwise in radians. Empty and complete turns SHALL remain distinct. Invalid commands, bounds and budgets SHALL produce located errors. Reports SHALL expose rebuilds, upload bytes, layout and text measurement counts.

#### Scenario: Draw an empty and a complete ring

- **WHEN** one viewport displays zero and full sweeps, a moving dashed sector and enough shapes to exceed one buffer
- **THEN** empty coverage stays clear, the full ring closes, dash phase advances and batch splits preserve order and edge coverage across high-density views

#### Scenario: Compile a curved icon and hole

- **WHEN** an author uses relative and absolute lines, curves and arcs with a non-square view box and nested filled contours
- **THEN** the stroke icon fits 24 by 24 units without distortion within 0.125 UI unit chord error, and filled vectors obey the chosen winding rule

#### Scenario: Reject path data

- **WHEN** a path contains an invalid command or exceeds its segment budget, or a ring has an invalid radius
- **THEN** the diagnostic gives the source, command and character position or offending property, and the applicable limit before replacing valid geometry

### Requirement: Shadowed text group opacity

Group opacity SHALL apply once to the combined shadow and glyph coverage. An ordinary isolated shadowed label SHALL need no additional render target. Overlaps or filters needing isolation SHALL preserve group semantics and report each required group's node, reason and bytes. Explicit cascade opacity SHALL retain its per-item behavior.

#### Scenario: Half-opacity label

- **WHEN** a single ordinary shadowed label at opacity 0.5 is composited over black, white and transparent backgrounds
- **THEN** each channel matches an isolated group reference within 2/255 and the additional target count is zero

#### Scenario: Overlapping glyphs and blur

- **WHEN** a complex blur or overlapping group needs isolation and an adjacent label requests cascade
- **THEN** the first agrees with the isolated reference, its group memory and reason are visible, and the second retains the requested per-item result
