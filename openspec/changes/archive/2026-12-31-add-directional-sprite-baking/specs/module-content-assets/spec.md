# Spec Delta

## ADDED Requirements

### Requirement: Directional sprite frames

Authors SHALL be able to derive a set of frames from selected model actions and an ordered list of headings. The set SHALL share an orthographic scale, ground pivot, canvas and padding across actions, headings and batches. Each frame SHALL identify its source revision, action, heading, sample time, duration and logical anchor.

#### Scenario: Turn a character carrying a long weapon

- **WHEN** a loop of 18 samples is baked at eight headings with a shield on one arm and a weapon on the other
- **THEN** all 144 samples retain their handedness, depth ordering and common ground origin, including across page boundaries
- **AND** a locked frame that would clip the weapon or its declared outline identifies the affected heading, sample and excess before publication

#### Scenario: Choose the subject

- **WHEN** an artist chooses a scene placement with a separately attached head
- **THEN** the reviewed attachment follows its evaluated socket transform and participates in framing and occlusion
- **AND** choosing the model asset alone renders its own contents and exposes the difference in scope

### Requirement: Rebuildable sprite clips

A bake SHALL produce ordinary sprite textures and timed clips with a traceable regeneration source. It SHALL publish one complete reviewed generation, preserve unrelated files and reproduce the same bytes for the same inputs and pinned tools.

#### Scenario: Preserve timing and alignment

- **WHEN** a 0.6 second loop has 18 equal samples and runs at 60 simulation steps per second
- **THEN** the clip plays for 36 steps (36,000 animation ticks), two steps per image, with one visit to the first image per cycle
- **AND** restoring the trimmed frame on any page places each opaque pixel at the same logical offset as the original image

#### Scenario: Regenerate a shorter set

- **WHEN** an artist replaces an earlier export with fewer headings
- **THEN** only obsolete files owned by the prior generation retire after successful publication
- **AND** a write failure, edited output or changed source preserves the previous complete generation and identifies the conflict
