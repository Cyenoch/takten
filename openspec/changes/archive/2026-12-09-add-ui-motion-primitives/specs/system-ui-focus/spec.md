## ADDED Requirements

### Requirement: Press entry protection

The UI SHALL allow an activation predicate on a pressable. The predicate SHALL be sampled at the original gesture start or at the instant of a direct activation. A blocked gesture SHALL trigger neither activation nor its sound.

#### Scenario: Drag back into a protected button

- **GIVEN** a pointer starts a press before a screen's input guard opens
- **WHEN** it leaves the target, returns after the guard opens, and releases
- **THEN** the action is suppressed and a new press can activate it.

### Requirement: Shared rejection feedback

The UI SHALL allow a caller to throttle rejection shakes and their companion callback across targets using elapsed UI time, with caller-defined motion values. With reduced motion enabled, it SHALL skip the shake and retain the callback.

#### Scenario: Repeated invalid actions

- **GIVEN** two targets share the same rejection feedback
- **WHEN** both requests arrive within its cooldown
- **THEN** only the first shakes and calls the callback, and a request after the cooldown can do both again.

### Requirement: Silent timeline completion

The UI timeline SHALL allow explicit completion without dispatching pending callback cues. It SHALL settle visual tracks as it would on ordinary completion.

#### Scenario: Skip a timed reveal

- **GIVEN** a running timeline with later visual tracks and a sound cue
- **WHEN** the caller completes the timeline silently
- **THEN** the visual tracks finish, the completion promise resolves, and the sound cue does not run.
