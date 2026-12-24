## ADDED Requirements

### Requirement: Contained interactive web game surface

The project SHALL be able to set `targets.web.fit` to `contain` to center the largest game surface matching the aspect ratio of `viewSize` in the generated Web development, Web release and Cloudflare game pages. The default SHALL fill the viewport. Camera, UI, safe insets and input SHALL use the same surface.

#### Scenario: Window changes shape

- **WHEN** the player resizes a contained game to a wider or taller window
- **THEN** the entire game remains visible with black bars where needed and pressing a bar cannot begin an in-game gesture

#### Scenario: Touch device rotates away from the authored orientation

- **WHEN** a contained non-square game on a touch-primary Web device faces the wrong orientation
- **THEN** the player sees a rotation hint, inputs release and the host suspends the game until both the orientation matches and the page is visible, without accumulating play time while suspended
