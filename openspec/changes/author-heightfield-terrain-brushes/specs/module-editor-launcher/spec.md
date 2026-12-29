## ADDED Requirements

### Requirement: Terrain brush and stroke history

The editor SHALL offer raising, lowering, leveling, smoothing and surface tint painting for a selected Terrain3D backed by an opted-in terrain data file. It SHALL show the terrain hit and stroke radius, preview a stroke on the selected surface, and accept each changing stroke as one reversible edit through the project command session.

#### Scenario: Brush over a transformed tile

- **WHEN** an author selects a tile, changes the brush settings and drags over a slope
- **THEN** the preview and the committed stroke target the same local samples within the tile bounds
- **AND** samples outside the brush footprint keep their original values

#### Scenario: Save and reopen

- **WHEN** an author paints a surface, undoes the stroke once, redoes it, saves and reopens
- **THEN** the data and rendered surface match each history state and the reopened file matches the saved result

#### Scenario: Cancel or lose a target

- **WHEN** the author cancels a drag, switches documents, or loses the editable source before commit
- **THEN** the tentative surface is discarded and the project history contains no partial stroke

#### Scenario: Invalid terrain data

- **WHEN** a terrain authoring file has invalid dimensions, samples or color values
- **THEN** validation identifies the file and invalid field before publication

### Requirement: Project-defined 3D display offsets in the edit viewport

An editor plugin MAY supply world-space translations for named entities in the open document. The viewport SHALL apply the nearest explicit translation to each spatial branch for display, picking and transform handles. The project owns the grounding policy. The editor SHALL preserve the authored transforms, Inspector values, simulation state and command history when computing the preview.

#### Scenario: Sculpt beneath an anchored object

- **WHEN** a project applies its terrain sampling rule to a prop and the author raises the ground during a stroke
- **THEN** the prop and its visual children move with the temporary surface and can be picked at the displayed positions
- **AND** a branch with an explicit zero translation stays fixed
- **AND** cancelling, undoing or redoing the stroke shows the corresponding height without an extra transform edit

#### Scenario: Move an offset object

- **WHEN** the author drags a transform handle on an offset object under a transformed parent
- **THEN** the gesture starts at the displayed position and commits only the authored local change
- **AND** cancelling the drag, undoing it or rebuilding the preview never bakes the display translation into the object

#### Scenario: Change documents or remove the preview rule

- **WHEN** the open document changes, a provider stops returning an offset, or the plugin scope closes
- **THEN** the next draw uses only the current document's active offsets, including when entity IDs are reused
- **AND** Play and projects without a provider use their ordinary display transforms

#### Scenario: A prop shares a transformed parent with its ground

- **WHEN** a project grounds a branch relative to a terrain under a common ancestor
- **THEN** the preview can add just the difference between the terrain and that ancestor's reference plane at the prop's support point
- **AND** moving or undoing the common transform preserves the prop's authored clearance and the relative poses of its visual children
