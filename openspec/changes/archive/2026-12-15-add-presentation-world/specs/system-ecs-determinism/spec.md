## ADDED Requirements

### Requirement: Presentation World

The system SHALL offer an App a second World, with the components and relations of the simulation World, for entities that only show the game. It SHALL NOT be part of snapshots, state hashes, recordings or restores, and its entities SHALL NOT change any id, snapshot byte or state hash of the simulation World. Render backends SHALL draw both Worlds in one sort order.

#### Scenario: Visuals leave the simulation untouched

- **WHEN** two equal simulations run the same steps and only one spawns, moves and destroys presentation entities between steps
- **THEN** the next gameplay entity id, the snapshot bytes and the state hash are equal in both after every step

#### Scenario: Visuals survive a restore

- **WHEN** the simulation World is restored to an earlier snapshot while a presentation entity exists whose id is also alive in the simulation World
- **THEN** the presentation entity keeps its handle and pose and is still drawn

### Requirement: Cameras and listeners of the presentation World

While the presentation World has a camera to show on the canvas, the system SHALL show its cameras there and not those of the simulation World; cameras that draw into a texture SHALL draw from either World. Post effects of a camera SHALL be read from its own World. While the presentation World has a listener, the system SHALL hear the game from the listeners there. A choice among cameras or listeners SHALL belong to the World it was made for and SHALL NOT be looked up in the other.

#### Scenario: Cameras that are visuals

- **WHEN** the presentation World gets two active cameras with a post effect on one and the simulation World is restored to an earlier snapshot
- **THEN** the views are those two cameras where the game last put them, the post effect is found for its view, and once neither is active the camera of the simulation World shows again

#### Scenario: A choice made among the cameras of the game

- **WHEN** one of two cameras of the simulation World was chosen to be shown and a camera of the presentation World with the id of the other becomes active
- **THEN** no error is raised, the presentation camera shows, and the chosen camera shows again once the presentation camera is inactive
