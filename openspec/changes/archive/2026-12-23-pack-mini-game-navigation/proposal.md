## Why

Frostline's baked navigation table occupies 4,368,027 bytes in a generated module. The WeChat and Douyin builds exceed their main package budgets before they include the game's textures and audio.

## What Changes

- Pack large main-package scenes, prefabs and baked navigation tables losslessly when generating mini-game releases. Restore the same entities, text, map keys and digests before the game starts.
- Keep generation for editing, tests and other targets independent of this transport.
- Use the existing scoped package loader for Frostline's models, terrain and sound. Report real package sizes.

## Capabilities

### Modified Capabilities

- `module-build-packaging` owns generated game modules and mini-game release sizes.

## Impact

The build owns both ends of this encoding. The navigation bake, runtime API, project schema and existing host package limits stay consistent across targets.
