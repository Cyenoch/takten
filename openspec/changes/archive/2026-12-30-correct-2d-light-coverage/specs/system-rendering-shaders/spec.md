# Spec Delta

## ADDED Requirements

### Requirement: Shadow admission by 2D view

Only lights able to affect a visible receiver layer within the current view SHALL compete for that view’s shadow budget. Ties SHALL resolve consistently across view order, repeated frames and resource reuse.

#### Scenario: Flood a hidden layer

- **WHEN** a camera sees one weak light behind a wall and a hidden layer gains 16, 32 or 64 stronger lights at the respective low, medium or high budget
- **THEN** the wall shadow and exposed reference pixel match the isolated view on WebGL2 and WebGPU

#### Scenario: Reverse a split view

- **WHEN** a minimap and two opposing cameras render in reverse order to shared and separate targets while a door opens and closes
- **THEN** each matches an isolated render at that door state and equal-priority lights keep their selection

### Requirement: Visible material coverage in the normal buffer

A lit sprite SHALL contribute normals according to its final per-pixel coverage after material sampling, opacity, transforms, clipping and masks. Normal blending SHALL preserve underlying surfaces at zero coverage and follow the declared compositing rule at fractional coverage.

#### Scenario: Reveal a textured background

- **WHEN** a foreground material outputs zero opacity over two distinctly lit normal samples
- **THEN** both pixels match a hidden sprite and a zero-alpha sprite independently on each backend at medium and high quality

#### Scenario: Scrub a masked edge

- **WHEN** a mirrored and rotated foreground with a cutout passes through zero, half and full coverage over a second layer
- **THEN** holes retain the background, full pixels show the foreground orientation and intermediate values match a reference composition without a rectangular fringe
