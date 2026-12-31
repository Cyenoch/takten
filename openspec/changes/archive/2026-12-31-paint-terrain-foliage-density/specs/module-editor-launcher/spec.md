# Spec Delta

## ADDED Requirements

### Requirement: Paint and erase terrain foliage density

The terrain tool SHALL let authors paint density toward a chosen value, erase toward zero and preview seed-based placement on the selected tile. A completed stroke SHALL write one reversible change to the shared terrain source. Density edits SHALL preserve heights and vertex colors.

#### Scenario: Paint a cropped tile under a transformed parent

- **WHEN** an author paints a strip on a rotated tile, crosses a gap and releases on the tile
- **THEN** the preview respects the tile bounds and stroke breaks, and reopened placements match the preview for the same seed and spacing
- **AND** other uses of the terrain reflect the same source samples in their own transforms

#### Scenario: Erase and undo

- **WHEN** the author erases a patch, undoes it, then cancels another stroke
- **THEN** the original coverage returns, including across the shared edge, and only the committed stroke contributed to history
- **AND** a stroke that changes no samples adds no edit or empty mask to the file
