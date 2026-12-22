# Author editable content with transactional TypeScript scripts

## Why

A developer can already generate a tile region or build a world at runtime. Automating a whole level also needs an inspectable change set, an undo boundary and a way to preserve hand edits on the next run.

## What Changes

- Let trusted project scripts return typed batches from the existing command catalog and preview them against one revision before applying.
- Give one-time generation explicit ownership of chosen inputs, with safe re-runs and a single undo.
- Keep seeded generator-backed maps reproducible, previewable and convertible into ordinary editable cells through one explicit action.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `module-cli-mcp` Plan and apply trusted TypeScript command batches via existing tool and session boundaries.
- `system-navigation-ai-procgen` Define deterministic generation and repeat runs that respect authored content.
- `system-tilemap-dual-grid` Expose generated map ownership and an undoable conversion to editable cells.

## Impact

Uses `@takten/commands`, `@takten/session`, `@takten/cli`, the Editor, `@takten/procgen` and `@takten/tilemap`. The first examples use a scene placement script and a Mapmaker-style map.

Requires `unify-component-authoring-contracts` and `bind-tools-to-project-snapshots`.
