## ADDED Requirements

### Requirement: Minimum usable Web game surface at startup

A project MAY set `targets.web.minimumViewport` to a positive integer width and height in CSS pixels. Web development, Web release and Cloudflare pages SHALL wait for both dimensions, excluding black bars and unsafe insets, before showing the loading screen, requesting game code or assets, starting game services or joining a room. The page SHALL choose one localized prompt based on usable space and input capabilities.

#### Scenario: A small touch screen cannot fit the game in either orientation

- **WHEN** a visitor has a coarse primary pointer without hover, no fine or hovering pointer, and insufficient space in both orientations
- **THEN** the page offers to continue on a computer in English or Chinese according to the browser's languages
- **AND** the copy action offers only the origin and path of the game page, with a selectable link if clipboard access fails

#### Scenario: Rotating a touch screen makes the game fit

- **WHEN** the current game surface is too small and rotation would provide enough usable space on a touch-only screen
- **THEN** the page asks the visitor to rotate the device and waits for enough space

#### Scenario: Enlarge a desktop window

- **WHEN** a window with a fine or hovering pointer is too small, including on a touch laptop
- **THEN** the page asks the visitor to enlarge the window
- **AND** reaching both minimum dimensions starts the game once with its original URL and normal loading and error recovery
- **AND** a touch laptop with a fine or hovering pointer can play in a tall window without a rotation prompt
- **AND** subsequent window changes preserve the running session

#### Scenario: Games and tools with independent viewport sizing

- **WHEN** a project omits the minimum or the development tools launch a capture or paired playtest
- **THEN** the page supports the existing startup behavior at the chosen size

## MODIFIED Requirements

### Requirement: Contained interactive web game surface

The project SHALL be able to set `targets.web.fit` to `contain` to center the largest game surface matching the aspect ratio of `viewSize` in the generated Web development, Web release and Cloudflare game pages. The default SHALL fill the viewport. Camera, UI, safe insets and input SHALL use the same surface.

#### Scenario: Window changes shape

- **WHEN** the player resizes a contained game to a wider or taller window
- **THEN** the entire game remains visible with black bars where needed and pressing a bar cannot begin an in-game gesture

#### Scenario: Touch device rotates away from the authored orientation

- **WHEN** a running contained non-square game on a touch-primary Web device faces the wrong orientation and its rotation lock applies
- **THEN** the player sees a rotation hint, inputs release and the host suspends the game until both the orientation matches and the page is visible, without accumulating play time while suspended
- **AND** for a game with a minimum viewport, this rotation lock applies only to a coarse primary pointer without hover and without any fine or hovering pointer

#### Scenario: A contained touch game opens in the wrong orientation

- **WHEN** a game with a minimum viewport opens with its rotation lock active and turning the device would make the game playable
- **THEN** the page asks the visitor to rotate before requesting the game, even if the hidden frame meets both minimum dimensions
