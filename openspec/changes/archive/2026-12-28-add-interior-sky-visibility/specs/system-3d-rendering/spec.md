## ADDED Requirements

### Requirement: Local sky visibility on lit surfaces

A transformed `Interior3D` SHALL retain a fraction `skyVisibility` in [0, 1] of linear ambient, hemisphere and environment illumination at each lit fragment, including diffuse, specular and clearcoat response. The default of 1 SHALL preserve the outdoor result. Direct lights, emission, unlit color, coverage, depth and exposure SHALL remain independent of the fraction.

#### Scenario: Looking through a doorway

- **WHEN** a camera outside a rotated room sees one floor continuing into the room, a glossy prop and a moving character
- **THEN** the covered portions receive the room's indirect light, the uncovered portions receive outdoor light, and the transition follows the displayed surfaces even for batched copies without room membership

#### Scenario: Interior fixtures

- **WHEN** the retained fraction drops to zero in a room containing a point light, a spotlight, directly sunlit geometry and a glowing unlit sign
- **THEN** the direct light, its shadows, the sign and the emitted radiance retain their contributions while external reflections disappear

### Requirement: Exterior openings and bounded room selection

Each exterior `Opening3D` SHALL admit sky at its rectangle with smooth falloff to the room value over `skyReach` metres (default 2.5). A reach of zero or a destination room SHALL admit no exterior light. Overlapping openings SHALL use the strongest transmission in their room and overlapping rooms SHALL use the lowest resulting visibility. Each view SHALL have a finite, quality-dependent budget for nearby rooms and openings.

#### Scenario: A window above a sill

- **WHEN** a lit surface passes an open window, a solid wall and a passage to a second room
- **THEN** the brightest transition follows the window, fades with distance in metres and disappears when the window's reach becomes zero

#### Scenario: Independent views after preparation and recovery

- **WHEN** two cameras face different groups among hundreds of rooms, exchange order, lower quality, then recover the rendering device
- **THEN** each view uses its own nearby rooms within the active budget, the first restored frame reflects current poses and settings, and sky visibility introduces zero depth or fullscreen passes

#### Scenario: Walking towards a doorway in a crowded perspective view

- **GIVEN** a stationary lit surface visible through an exterior opening and more rooms or openings than the current tier can admit
- **WHEN** a camera translation exchanges the last two candidates or a turn brings another room across a frustum edge
- **THEN** the surface's sky response SHALL transition continuously through the corresponding budget boundary
- **AND** a camera inside a single room SHALL retain its authored sky visibility and eligible nearby openings, independently of the previous view

#### Scenario: Panoramic sky and atmospheric fog

- **WHEN** two perspective views use panorama backgrounds, height fog and the same environment texture for reflections
- **THEN** each background keeps its own intensity while local sky visibility affects the diffuse, metallic and clearcoat surfaces in that view

#### Scenario: Entering from beyond the view

- **WHEN** a view prepares a visible receiver with a room outside the frustum and the receiver then travels into and out of the room
- **THEN** its existing lit program handles the room changes, including a fully open room, with no pipeline compilation on crossing

#### Scenario: Preparing the first interior after a frame is displayed

- **WHEN** a view has already drawn a lit surface and a subsequent scene preparation includes the first interior
- **THEN** picking continues to use the displayed view until publication and the next draw uses the prepared lighting pipeline without compiling it again

#### Scenario: Invalid values in a document

- **WHEN** an edit supplies a sky fraction outside [0, 1] or a negative reach
- **THEN** validation identifies the affected entity, component and field before publishing the edit

#### Scenario: Relighting a previously illuminated view

- **GIVEN** a displayed room lit by a hemisphere and a local fixture that has since left the visible set
- **WHEN** an update introduces a new indoor lighting layout and is prepared before display
- **THEN** the renderer SHALL preserve the active lighting layout during preparation so the first updated draw reuses its prepared physical pipelines
- **AND** absent fixtures SHALL contribute no energy
