## ADDED Requirements

### Requirement: Inspect the effective spatial camera configuration

The Frame Debugger SHALL show each captured view's backend, tier, sample count, HDR mode and requested and resolved anti-aliasing by camera, World, seat, destination and step. It SHALL show applied and skipped effects with reasons, distinguish shared material, decal and particle admission from per-view work, and identify held outputs without crediting a new pass.

#### Scenario: A constrained second camera

- **WHEN** an author inspects a perspective camera and a held texture camera, then refreshes the latter as an orthographic camera with depth of field requested
- **THEN** the selected image retains its own identity, the held capture claims no new effects and the refreshed view identifies orthographic projection as the reason depth of field was skipped
- **AND** the first camera keeps its own resolved anti-aliasing, effects and surface evidence

#### Scenario: Explain lost detail

- **WHEN** a lit material receives a normal-mapped mark, a color-only receiver accepts an optional normal fallback and a particle output exceeds its quality budget
- **THEN** the captured diagnostics and the editor identify the actual material paths, the color-only decal decision and the limiting particle budget
- **AND** refreshing after hiding the projector and clearing the emitter removes their previous work from the capture
