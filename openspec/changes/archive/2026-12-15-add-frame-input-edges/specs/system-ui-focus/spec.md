## ADDED Requirements

### Requirement: Gamepad buttons of menus

The system SHALL let an application choose which gamepad buttons confirm, go back, hold and switch between groups in menus, with more than one button for the same, and keep the defaults for what is not chosen.

#### Scenario: Start goes back

- **WHEN** back is given to buttons 1 and 9 and each is pressed once in a menu
- **THEN** the menu is asked to go back twice
