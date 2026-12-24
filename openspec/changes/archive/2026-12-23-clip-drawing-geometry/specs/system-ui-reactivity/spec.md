## ADDED Requirements

### Requirement: Overflow clips include custom drawing geometry

The UI SHALL clip the transformed triangles of a descendant `Drawing` to each ancestor with `overflow: "hidden"`, including geometry outside the drawing's layout box. Inspection and rendering SHALL use the current geometry after a reactive change.

#### Scenario: A changing drawing inside a fixed window

- **WHEN** a drawing inside a square clipping window changes from an inset shape to a shape that crosses the window edge while its layout rectangle stays inside
- **THEN** the crossing shape is clipped on that frame and returns to normal when the shape fits again

#### Scenario: A translated mesh reaches a rounded corner

- **WHEN** a nested drawing with a small layout box emits triangles into a rounded corner of an ancestor clip
- **THEN** the clipped corner stays clear after the nested transform is applied
