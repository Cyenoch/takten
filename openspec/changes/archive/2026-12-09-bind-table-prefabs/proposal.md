## Why

A table row can select an asset by path. Prefabs need the same validation so a row can select a built prefab and its dependencies.

## What Changes

- Support project-relative prefab paths in `col.asset("prefab")`.
- Offer project prefabs in the table editor's asset picker.
- Document how a validated row selects built prefab data for preparation and spawning.
- Report unprepared prefab assets before spawning in development.

## Capabilities

### Modified Capabilities

- `module-localization-tables` validates prefab references in tables.
