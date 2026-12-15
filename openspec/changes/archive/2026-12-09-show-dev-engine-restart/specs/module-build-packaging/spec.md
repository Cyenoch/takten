## ADDED Requirements

### Requirement: Dev engine source changes

The development server MUST refuse game builds whose engine sources disagree with the running tools. It SHALL deliver a restart instruction to open game pages independently of their load state. The CLI SHALL restart its server on the same address after a short debounce, and open pages SHALL reload when it returns.

#### Scenario: Engine source changes while the game loads

- **GIVEN** a browser is loading the game from a development server
- **WHEN** a source file used by the tools or the browser build changes
- **THEN** the page shows that the server needs a restart before the page finishes loading
- **AND** a fresh page request reports the restart with the changed path.

#### Scenario: Resume development after restarting the server

- **GIVEN** a browser page shows the restart instruction
- **WHEN** a fresh dev server starts on the same address
- **THEN** the browser loads the game from that server.

#### Scenario: Restore the original engine sources

- **GIVEN** the server has reported changed engine sources
- **WHEN** all changed sources are restored before the server restarts
- **THEN** the reload channel SHALL clear the diagnostic and reload from the active server.

#### Scenario: Replacement server fails to start

- **GIVEN** the CLI has detected a source change and shown a restart instruction
- **WHEN** the replacement server fails at startup
- **THEN** the CLI SHALL stop its restart attempts and report the failure while open pages retain the restart instruction.
