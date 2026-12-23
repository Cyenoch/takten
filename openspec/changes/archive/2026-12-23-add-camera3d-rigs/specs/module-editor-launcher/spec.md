## ADDED Requirements

### Requirement: Audition a spatial camera rig

Authors SHALL be able to bind a subject, edit rig limits, audition a shot and inspect the pivot, desired and resolved eye, near plane and obstruction status in the spatial viewport. Free editor navigation and temporary audition controls SHALL keep independent poses.

#### Scenario: Preview, adjust and undo

- **WHEN** an author previews the camera at a closed door, orbits locally, commits a pitch limit and leaves preview
- **THEN** the preview matches the game view at the same sample, the editing view returns and one undo removes only the authored adjustment

#### Scenario: Edit a blocker before Play

- **WHEN** an author previews a protected shot, moves a closed door out of the way and restores it while the game is at step zero
- **THEN** each preview uses the current document, the closed shot matches the committed game shot for identical poses, the open shot restores the requested distance immediately and the simulation stays at step zero
