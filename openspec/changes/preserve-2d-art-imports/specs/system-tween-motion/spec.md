# Spec Delta

## ADDED Requirements

### Requirement: Imported skeletal motion fidelity

Supported skeletal animation SHALL preserve weighted deformation, animated IK, nested transforms, skins, event order and sound markers at source times. Unrepresentable behavior SHALL require a reviewed conversion with documented differences or block publication.

#### Scenario: Sample a DragonBones 5.5 action

- **WHEN** a skinned arm deforms during an IK weight change and a nested attachment emits two same-time cues at a loop boundary
- **THEN** reference samples agree at keys and intermediate poses, cue order and multiplicity survive playback and seeking stays silent
