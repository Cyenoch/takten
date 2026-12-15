## ADDED Requirements

### Requirement: Dual-grid masks from an atlas block

The system SHALL derive the 16 dual-grid mask tiles from an atlas block given its source, origin cell, tiles per row and the corner mask drawn at each position, and SHALL reject a layout that does not name every mask from 0 to 15 exactly once, reporting the offending position.

#### Scenario: Tiles follow the drawn layout

- **WHEN** a dual grid is built from a block of two rows of eight tiles at atlas cell (2, 5) whose order differs from mask order, and one logical cell is filled
- **THEN** each visual cell around it shows the atlas tile whose layout entry equals its corner mask

#### Scenario: Invalid layout

- **WHEN** a layout repeats a mask, has fewer than 16 entries or contains 16
- **THEN** the call fails and the message names the layout index and, for a repeat, the earlier index
