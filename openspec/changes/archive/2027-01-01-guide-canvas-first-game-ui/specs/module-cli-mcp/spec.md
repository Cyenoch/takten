# Spec Delta

## ADDED Requirements

### Requirement: Discoverable canvas game UI

New game projects SHALL guide coding agents to build player-facing interfaces on the game canvas with Takten TSX. The project reference SHALL give new and existing games an executable example covering mounting, reactive content, controls, input routing and verification.

#### Scenario: Start a game in the CLI or launcher

- **WHEN** an author creates a blank, action or full-stack game
- **THEN** the root `AGENTS.md` identifies the game entry, the UI packages and the route to a working example
- **AND** the action starter has an editable TSX HUD with a control that drives an existing gameplay action.

#### Scenario: Add a menu to an existing game

- **WHEN** an author regenerates project docs and follows the game UI example from the project index
- **THEN** the example builds with the project's Takten JSX runtime and exposes interactive content through the engine UI tree
- **AND** regeneration preserves the author's source and root instructions.

### Requirement: Advisory game DOM UI diagnostics

CLI and MCP project checks SHALL report a `dom-game-ui` warning for identifiable browser-only interface construction in game client source. The warning SHALL include its source location, explain the portability issue and point to a concrete Takten alternative. This warning alone SHALL permit a successful check.

#### Scenario: Replace a browser overlay

- **WHEN** a game mounts a DOM renderer or creates and attaches an HTML button or panel in client code
- **THEN** CLI and MCP checks identify the originating source and suggest the canvas UI route
- **AND** replacing the overlay with a Takten TSX component clears that warning.

#### Scenario: Keep browser integrations distinct

- **WHEN** a project uses a hosting canvas, browser measurements, text input bridges, unrelated local APIs, tests, server modules or a separate admin web app
- **THEN** those uses alone produce no game DOM UI warnings.
