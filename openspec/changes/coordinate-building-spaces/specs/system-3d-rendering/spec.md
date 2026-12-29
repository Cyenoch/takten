# Building spaces and sections

## ADDED Requirements

### Requirement: Shared building spaces

A game SHALL be able to identify rooms, outside decks and stair connections in the same spatial coordinates, by building, part and floor. Support and coverage queries SHALL respect composed affine transforms, explicit floor holes and the current physical structure. Results SHALL be deterministic before any model loads and independent of camera visibility.

#### Scenario: A stairwell under a roof

- **WHEN** two rooms, a balcony and a flight share a rotated and scaled parent and a player climbs through a hole in the upper slab
- **THEN** the rooms report distinct floors at the same horizontal position, the stairwell exposes its treads, the balcony stays outside, and the roof shelters both rooms
- **AND** the adjoining deck on the same floor identifies its own building

#### Scenario: Remove and replace a ceiling

- **WHEN** a builder removes one ceiling panel from a stack of three and then restores a checkpoint with the old layout
- **THEN** the nearest covering panel advances to the next surviving layer and returns to the restored one, while adjacent panels and openings keep their own coverage
- **AND** removing the last overhead panel exposes only its footprint to weather

#### Scenario: Invalid structure

- **WHEN** a part uses an unusable spatial basis or a passage names a missing room
- **THEN** creation reports the offending identifier and invalid input before publishing a partial structure

### Requirement: Propagation between spaces

A game SHALL be able to query connections through openings and stairs, and check vertical transmission across surviving layers. Physical changes to a door, window, wall or floor SHALL affect passage and sound according to the current opening, independently of drawing a section. Aligned holes SHALL transmit through every open layer until a solid surface intervenes.

#### Scenario: Door and stairs

- **WHEN** two rooms have a door, a window and a stair connection to another storey and the door closes
- **THEN** the door stops admitting walkers and its sound transmission changes, the window retains its own transmission, and the stair linkage still reaches its landing

#### Scenario: Open a shaft

- **WHEN** the middle floor of a shaft is intact and the upper floor is open, then the middle panel is dismantled
- **THEN** the intact layer first blocks direct transmission and the aligned openings then expose the lower floor, while an offset opening stays blocked

### Requirement: Storey sections and shadow-only drawables

A section SHALL identify the selected building and floor, preserve lower geometry behind real holes, and leave unrelated buildings intact. A shadow-only drawable SHALL contribute to eligible shadow maps and stay out of the camera image, depth and displayed picking on WebGL2, WebGPU and native views. The existing visibility, layer, casting and shadow reach policies SHALL still apply.

#### Scenario: Step between floors in connected buildings

- **WHEN** the selected floor advances at the chosen point along a flight beside another building
- **THEN** the upper floor becomes visible, foreground walls can use a section, lower geometry remains available through the stair opening and the neighbouring roof stays whole

#### Scenario: Approach a cut roof

- **WHEN** a camera enters the bounds of a roof set to shadow-only and a second camera draws the same scene
- **THEN** both views expose the interior, only visible receivers can be picked and the intact roof casts eligible shadows even at zero camera distance
- **AND** disabling casting, exceeding the independent shadow reach, hiding the drawable or removing it suppresses those shadows

#### Scenario: Change a retained instance

- **WHEN** a repeated model switches between full visibility and shadow-only presentation and then leaves the world
- **THEN** the other instances retain their own visibility and a new occupant of the released slot inherits no section state
