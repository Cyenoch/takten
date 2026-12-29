## ADDED Requirements

### Requirement: Declared terrain inputs to recorded simulation

Projects MAY declare that fixed steps sample terrain. CLI and Editor Play SHALL include declared heightfield names, grid dimensions, extents, heights, placement sources and effective world transforms in the recording identity. Tint, materials, render detail and terrain used only for display SHALL preserve simulation compatibility.

#### Scenario: A changed terrain affects construction

- **WHEN** a designer raises one vertex, resizes a survey, switches a terrain source, or moves the terrain through a parent or a mixed game and display anchor
- **THEN** a recording made from the earlier simulation identifies different content
- **AND** an unsaved Play capture and the same inputs saved and recorded from the command line identify the same content

#### Scenario: A running simulation has already captured the ground

- **WHEN** an author changes an input that affects terrain sampling during Play
- **THEN** fixed steps and replay continue with the captured inputs or Play requests a restart before publishing the incompatible revision
- **AND** undoing an incompatible edit restores compatibility without altering the original recording

#### Scenario: Repaint without changing the simulation

- **WHEN** the author changes only surface tint or another display property
- **THEN** the recording remains compatible and the visual edit can be displayed in Play without restarting the simulation
- **AND** a project that uses terrain only for display can still change its placement as artwork
