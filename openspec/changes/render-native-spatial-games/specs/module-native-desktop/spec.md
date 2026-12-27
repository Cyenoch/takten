## ADDED Requirements

### Requirement: Native spatial presentation

A native client selecting spatial graphics SHALL render its active 3D views on the host device through bounded frame submission. It SHALL compose depth-tested scenery, animated actors, equipped objects and screen UI in their authored order. The backend SHALL keep device resources scoped to the owning runtime and surface an explicit failure when a required input cannot be prepared.

#### Scenario: An operator lands in a populated valley

- **WHEN** the player chooses an operator, leaves the carrier and lands with other players
- **THEN** the presented world follows the live camera, depth hides occluded surfaces and the HUD stays aligned with the viewport
- **AND** the host renders uploaded shared geometry and current actor poses without a browser process or per-entity FFI submission

#### Scenario: Draw retained HUD vectors over a spatial view

- **WHEN** the lobby or in-game HUD draws a retained path, polyline, arc or sector
- **THEN** the native renderer uses its actual shape, paint, transformation, opacity and clipping, including overlays with zero layout size
- **AND** changing sweep, dash phase or opacity updates the displayed shape without rebuilding retained path geometry

#### Scenario: Refresh an offscreen view periodically

- **WHEN** a live offscreen camera publishes a 3D view and holds its output between refreshes
- **THEN** the next refresh can reuse the same depth, color and shadow storage without recording the held view again
- **AND** resizing, replacing or releasing an output retires its old storage once the last view using it is gone

#### Scenario: Resource cleanup after an incomplete scene

- **WHEN** a model load fails after an upload or the scene exits while a resource is shared
- **THEN** acquired resources are released exactly once after the final owner exits and the next scene cannot draw stale bindings

### Requirement: Native controls and sound in spatial games

The native runtime SHALL deliver movement, relative pointer motion, buttons, wheel and focus changes to the same game actions used for gameplay. Voices SHALL play the decoded resource identified by the public asset handle and release preparation ownership with the scene.

#### Scenario: Capture, aim and release

- **WHEN** a player captures the mouse, moves, aims, fires and then loses focus
- **THEN** the view tracks the relative input, the requested sound plays through the selected audio device and capture is released on loss of focus
