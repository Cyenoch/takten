## ADDED Requirements

### Requirement: Inspect solved character motion

At a selected committed step the editor SHALL expose the movement owner, root request, pending displacement, requested and realized carry, actual travel, support and blocking normals alongside the character's animation. Reading a sample SHALL preserve motion and event state.

#### Scenario: Inspect before and after takeoff

- **WHEN** an author pauses on a lift, steps through a jump, then rewinds
- **THEN** support and carry refer to the inspected step, the earlier root request is visible again and inspection produces no extra movement, cue or push
