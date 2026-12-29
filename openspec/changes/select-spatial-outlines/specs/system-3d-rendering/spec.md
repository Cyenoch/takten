## ADDED Requirements

### Requirement: Live spatial selection

An Outline3D SHALL select one entity or its ChildOf subtree in the same World. The nearest active rule SHALL apply to each drawable. An empty part selects the whole drawable. A named part selects only matching model geometry. Each view SHALL honor the displayed pose, active level of detail, visible layers, masked coverage, clipping and instance identity. Shadow-only draws and blended surfaces SHALL contribute no selection.

#### Scenario: Select an actor with equipment

- **WHEN** an actor wearing a skinned coat holds an item while two cameras view different layers
- **THEN** the outline follows the displayed pose and visible equipment in each view without seams across overlapping parts or a second animation sample
- **AND** reparenting the item updates its membership on the next draw

#### Scenario: Select a local part of a repeated model

- **WHEN** a named part of one model shares an instanced draw with other occurrences and a second part shares its material and primitive
- **THEN** only the named triangles of that occurrence contribute and the other occurrences keep their appearance
- **AND** removing the selection, changing the displayed model or reusing the entity slot cannot leave a stale outline

#### Scenario: Independent view visibility

- **WHEN** matching numeric entity IDs occur in both Worlds and a model is a shadow-only caster in one view, clipped in a second and visible in a third
- **THEN** only the eligible instance in its selected World contributes its visible geometry, independent of view order

### Requirement: Occlusion and display width of spatial selections

Outline3D SHALL draw the exterior of selected opaque and masked geometry in an sRGB color at a width of 0 to 127 physical pixels. Width zero or two zero opacities SHALL disable the request. Opacity and occludedOpacity SHALL each be absolute values in [0,1]. Occluded opacity defaults to zero. A solid foreground at the source sample or the outline pixel SHALL select the occluded opacity.

#### Scenario: Move the camera and cross a wall

- **WHEN** a selected model moves behind an opaque wall in perspective and orthographic views at different distances
- **THEN** its visible exterior keeps the requested pixel width, a fully hidden model contributes no visible line by default and the wall remains intact
- **AND** a positive occluded opacity reveals only the hidden exterior at that opacity

#### Scenario: Resolve nearby selections

- **WHEN** outlines of different colors reach the same exterior pixel
- **THEN** the nearest silhouette supplies its style, with equal distances resolved by higher priority, then game World before presentation World and lower owner ID
- **AND** selected interiors retain their original appearance
