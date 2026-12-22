# Launch a scene by its gameplay identity

## Why

A layout can serve several game modes. Launching its path can create the right entities while skipping a mode's hooks and screen. Lampwright also distinguishes a normal title-screen start from an explicit room start.

## What Changes

- Let project startup and direct play target a registered definition with optional parameters or an explicit layout. Preserve the launch intent even when both use the same file.
- Resolve once for builds, Editor, CLI, MCP, tests and recording. Offer the applicable modes when opening a shared layout.
- Preserve existing path projects, diagnose invalid identities and keep startup assets available on each target.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `module-scene-prefabs` Specify the identity and lifecycle of definition and layout targets.
- `module-build-packaging` Resolve project defaults and direct launches consistently for each host, including dependency checks.

## Impact

Affects `@takten/scene`, project configuration, build startup, scene selectors, tools and run metadata. Existing path strings keep their layout meaning. Reproduction file encoding belongs to `preserve-reproduction-fidelity`.

This change can ship independently.
