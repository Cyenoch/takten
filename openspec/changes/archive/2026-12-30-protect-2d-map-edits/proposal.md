# Protect edits to imported maps

## Why

A Tiled layer accepted a paint command and saved the result. Running `takten types` with unchanged source then restored the imported cells without warning.

## What Changes

- **BREAKING** Reject direct edits to externally owned cells across authoring routes and offer an editable copy or persistent local overrides.
- Preview ownership, conflicts and loss before regeneration, including existing projects with ambiguous changes.

## Capabilities

### Modified Capabilities

- `system-tilemap-dual-grid` — Reject direct edits to externally owned cells across authoring routes and offer an editable copy or persistent local overrides.
- `module-content-assets` — Preview ownership, conflicts and loss before regeneration, including existing projects with ambiguous changes.

## Impact

P0. Tilemap editing, media map imports, content discovery and shared commands. This change can proceed independently.
