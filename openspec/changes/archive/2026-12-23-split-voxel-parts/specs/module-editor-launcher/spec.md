## ADDED Requirements

### Requirement: Preview voxel splits

The Parts panel SHALL support equal divisions and custom grid positions for the active part or its selected cells. A preview SHALL identify the pieces and changed cells and display the optional contact lines. Confirmation SHALL record one history entry.

#### Scenario: Adjust a split

- **WHEN** an artist previews four touching pieces, cancels, changes a cut, applies and undoes
- **THEN** the cancelled split never enters history and undo restores the original part, placement and surface

#### Scenario: Correct an invalid position

- **WHEN** an artist enters a repeated or out-of-range plane
- **THEN** the editor identifies the invalid positions and keeps the original part available for correction
