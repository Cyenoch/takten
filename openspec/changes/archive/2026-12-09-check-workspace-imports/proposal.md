# Check workspace imports

## Why

A local workspace link can allow a package to import a sibling without declaring it. A clean consumer install may then fail to resolve the import.

## What Changes

Add a workspace dependency check to `bun run check`.

## Capabilities

### Modified Capabilities

- `module-build-packaging` checks declarations for runtime imports between workspace packages.

## Impact

The repository check gains one Bun script.
