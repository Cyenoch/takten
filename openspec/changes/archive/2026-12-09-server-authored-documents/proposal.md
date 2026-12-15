## Why

Server simulations need the same authored prefab data as clients. Server builds currently fail when an entry imports `@project/documents`.

## What Changes

- Generate `@project/documents` and `@project/prefabs` in memory when a server bundle imports them. Include scenes assigned to client subpackages.
- Use the same authored component schema and prefab IDs for client and server builds.

## Capabilities

### Modified Capabilities

- `module-build-packaging` provides compiled document modules to server targets.
