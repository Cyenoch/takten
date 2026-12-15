## ADDED Requirements

### Requirement: Saves without registration

Every way to run a game SHALL give it the `Saves` service without the game adding a plugin, on the platform's storage. Whoever runs the game MAY give another `saves` plugin in its place before the game is configured; the editor's play mode gives the sandboxed one, so that open documents rewind with the sandbox storage. A `saves` plugin that the game adds itself stands in for either.

#### Scenario: A game that adds nothing

- **WHEN** a game whose `configure` adds no saves plugin is run, also one that does not pass its options on to `createApp`
- **THEN** `app.get(Saves).device` is the store of the device profile

#### Scenario: Played in the editor

- **WHEN** the same game is run with the sandboxed saves plugin among the default plugins
- **THEN** the `Saves` service of the app is the sandboxed one
