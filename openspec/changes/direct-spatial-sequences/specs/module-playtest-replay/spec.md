# Spec Delta

## ADDED Requirements

### Requirement: Fixed-step sequence movies

A movie SHALL start a fresh game from the selected sequence's scene, parameters, seed and frozen project inputs with isolated storage. It SHALL present step zero and every subsequent step in the half-open sequence interval. Output frame `i` samples step `floor(i × step rate / frame rate)`. The final picture lasts through its frame interval. Each picture SHALL reflect the same displayed step and state as the game, with models, effects, fonts, captions and interface settled before capture.

#### Scenario: Cold start and handoff

- **WHEN** a 60 Hz sequence of 121 steps is rendered at 30 fps with a delayed font and an animated actor
- **THEN** the 61 output pictures show steps 0 through 120 in increments of two, the first title uses the loaded font, the last picture precedes handoff and running the export again reproduces the captured simulation hashes

#### Scenario: Incomplete presentation

- **WHEN** a required model fails, a frame cannot settle or the game advances at a different rate from the sequence
- **THEN** capture fails with the affected asset or step and leaves the player's storage untouched

### Requirement: Same-run sequence sound

The movie SHALL contain the stereo mix of the recorded run including ambient loops, spatial and one-shot sounds, bus automation and music layers. Onsets and clip offsets SHALL use the game's fixed-step clock with the device's scheduled delays, independently of capture speed, audio hardware, user gestures and picture cadence. The reported cue evidence SHALL identify actual played sources and their positions on the output timeline.

#### Scenario: Cue between two pictures

- **WHEN** a 60 Hz game starts a sound on step 3 between pictures of steps 2 and 4 at 30 fps and the encoder stalls
- **THEN** the sound begins at sample 2400 of the 48 kHz mix plus its authored delay, the event appears once and the loop under it stays continuous

#### Scenario: Late decode and changing mix

- **WHEN** a sound loads during capture while music changes sections, a voice fades and a second voice changes pitch or pan
- **THEN** the mix includes the loaded sound at its scheduled time and applies the changes from the same game run, or reports a decoding failure with the source path

### Requirement: Restore a live sequence checkpoint

Tools driving a fixed-step sequence without recorded input SHALL be able to restore the latest retained world and sandbox at or before the requested step. They SHALL own checkpoints per run and invalidate affected history on edits. A miss SHALL leave the live state intact. Restoring SHALL advance no simulation step and sample no input.

#### Scenario: Rewind and resume a sequence

- **WHEN** the author seeks before the first checkpoint, then back through an archived boundary and continues forward
- **THEN** the miss reports no checkpoint, the restored world and sandbox belong to the same step and resumed playback matches the original run
- **AND** a second sequence cannot consume the first sequence's history
