## ADDED Requirements

### Requirement: Contact-aligned decal placement

A game SHALL be able to place a projected decal at a world point with a nonzero normal, positive projection depth and an optional roll in radians. Its local negative Z SHALL project inward, with the contact halfway through the volume. The frame SHALL be orthonormal. On level ground the top edge SHALL point toward negative world Z at zero roll. Positive roll SHALL rotate around the outward normal.

#### Scenario: Place marks on a slope and a wall

- **WHEN** a game projects marks on a sloped floor, a vertical wall and a ceiling at two roll angles
- **THEN** each projection includes its contact at the centre of its box and points into the receiver
- **AND** roll rotates the art in the tangent plane without changing its centre, scale or projection direction

#### Scenario: Reject an undefined projection

- **WHEN** the supplied point, normal, roll or depth is non-finite, the normal has zero length or depth is nonpositive
- **THEN** placement reports the offending input before a projector can receive an invalid transform
