# Spec Delta

## ADDED Requirements

### Requirement: Private match result pages

The regional room directory SHALL support an optional game-defined page selector for authenticated match results. The server SHALL derive the reader from the session and authorize the requested page for that player and match. Games MAY publish completed pages during play and persist them through settlement. Ordinary reads SHALL retain their existing settlement semantics.

#### Scenario: Read a completed page while the match continues

- **WHEN** a player requests a published page during play and repeats that request after reconnecting
- **THEN** both responses describe the same authorized record, independent of the currently observed player

#### Scenario: Separate private results by owner

- **WHEN** a different player requests the same selector and match or a client requests an unpublished or unsupported page
- **THEN** the server returns only that caller's authorized page or a typed failure and withholds other players' data

#### Scenario: Recover a page after settlement

- **WHEN** an authenticated participant reads a persisted page after the room closes
- **THEN** the game can return the same page under the original match and player binding
- **AND** reads without a selector still report the ordinary pending or complete match result
