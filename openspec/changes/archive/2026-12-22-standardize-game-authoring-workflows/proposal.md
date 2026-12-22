# Define Takten’s authoring architecture and project workflow

## Why

A developer, an agent and the Editor can currently disagree about where a value belongs and which version the game will run. Every operation needs one authoritative source, one validated route to change it and a reproducible path from source to ECS.

## What Changes

- Keep component definitions, systems, scene lifecycle and game rules in TypeScript. Keep screens in TSX and editable level content in its owning structured format.
- Resolve component defaults, prefabs and explicit instance overrides into initial ECS data. Keep live state in the World and require a deliberate authoring command to persist a permitted experiment.
- Route Editor, CLI, MCP and project scripts through the same content commands. Compile equivalent source inputs consistently for previews, tests and shipped games.
- Make the starter, project guidance and generated agent index agree on the source for each kind of change and its verification path.
- Show a playable TypeScript scene with an editable layout, an ordinary ECS system and a reusable prefab. Keep layout-only games and code-only scenes supported.
- Exercise the same edit from the Inspector and automation, regenerate derived files and run the project through its public entry points.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `module-cli-mcp` Make starter projects and project-aware authoring guidance agree with actual registrations and commands.
- `module-content-assets` Define authoritative sources and the path from editable content to runtime state, including ownership and conflict handling.

## Impact

The [architecture and implementation order](design.md) maps package ownership, project files, dependency order and a complete authoring-to-replay walkthrough. This change sets the shared rules and demonstrates them through `takten new`, project references, content discovery and the existing build pipeline.

Review the architecture first. Shipping its playable starter requires `unify-scene-entry-and-layout` and `unify-component-authoring-contracts`.
