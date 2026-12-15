## ADDED Requirements

### Requirement: Seat input devices for prompts

The system SHALL track the last input device independently for each focus channel and identify the gamepad when applicable. A key hint resolver inside a channel SHALL receive that channel so it can derive seat-specific prompts.

#### Scenario: Render prompts for two devices

- **GIVEN** two seats with prompts and different assigned devices
- **WHEN** one seat uses a gamepad and the other uses a keyboard
- **THEN** the prompt resolver receives the corresponding device and channel for each seat.
