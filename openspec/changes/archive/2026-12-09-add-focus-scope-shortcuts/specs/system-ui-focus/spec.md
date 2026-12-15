## ADDED Requirements

### Requirement: Consumable focus scope shortcuts

The system SHALL dispatch named key and gamepad button press edges to the active focus scope for the owning seat before masking game input. A consumed press SHALL stay masked through release. The scope SHALL expose the bindings used for dispatch so callers can derive device prompts. Global modal focus SHALL take precedence over seat scopes.

#### Scenario: Independent seat presses

- **GIVEN** two active seat scopes with the same named shortcut bound to button X and different physical keys
- **WHEN** the second seat presses X while the first seat still holds X
- **THEN** the second seat receives one shortcut press and the first seat receives no repeat.

#### Scenario: Consume a press that closes a scope

- **GIVEN** a scope shortcut and a game action on the same button
- **WHEN** the shortcut consumes the press and closes the scope
- **THEN** the game receives the button only on a subsequent press after release.
