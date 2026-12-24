## Why

Engine code can exceed the 4 MiB mini-game main package limit before assets ship.

## What Changes

WeChat and Douyin builds automatically load a local runtime while showing the startup screen.

## Capabilities

### Modified Capabilities

- `module-build-packaging` emits and accounts for the startup package.

## Impact

Mini-game releases gain one cold-start load. Deploy each release as a unit.
