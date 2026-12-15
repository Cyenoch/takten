## ADDED Requirements

### Requirement: Startup progress includes renderer preparation

Development and release start screens SHALL account for renderer preparation separately from file loading. Pixi shader warmup SHALL report progress based on completed warmup work, not elapsed time. The start SHALL report 100% only after drawing the game and immediately before dismissing the start screen.

#### Scenario: Warmup continues after scene files arrive

- **GIVEN** all startup files are available and the renderer has several drawables to warm up
- **WHEN** the renderer finishes warming some but not all of those drawables
- **THEN** startup progress SHALL advance as work completes without reaching 100%
- **AND** it SHALL reach 100% only after drawing the game.
