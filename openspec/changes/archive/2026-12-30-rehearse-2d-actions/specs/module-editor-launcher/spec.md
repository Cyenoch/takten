# Spec Delta

## ADDED Requirements

### Requirement: Fixed-step action trials

An author SHALL start an isolated Play trial from a chosen actor, target, scene, seed and input sequence. A single step ruler SHALL expose collision and damage volumes, contact outcomes, motion, cancel windows, hit stop, knockback, events, camera and audio cues as supplied by the game.

#### Scenario: Compare neighboring inputs

- **WHEN** a strike reaches a moving dummy and an interrupt is tried one step before and at the first legal cancel step
- **THEN** both trials show the actual decision, involved identities, displacement and feedback on the corresponding steps with absent game tracks marked unavailable

#### Scenario: Return to a pose

- **WHEN** an author scrubs a pose, runs a trial, pauses, seeks and exits
- **THEN** pose edits stay silent, playback emits sound only while running and closing the trial restores the edited pose, original world and undo history
