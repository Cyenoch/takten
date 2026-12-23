# Takten specifications

The canonical specifications define expected engine behavior and scenarios for verification. See the [generated reference](../llms.txt) for available components and authoring commands.

List specifications with `openspec list --specs`. Propose changes under [`openspec/changes/`](../../openspec/changes/) and run `openspec validate --all --strict --no-interactive` before archiving. See the [contribution workflow](../../CONTRIBUTING.md#openspec-workflow).

## Model authoring

- [Voxel modeling](../../openspec/specs/module-content-assets/spec.md#requirement-editable-voxel-source) covers painted geometry, palettes and delivery budgets. See the [editor workflow](../../openspec/specs/module-editor-launcher/spec.md#requirement-voxel-model-workspace) and [verification results](../../openspec/changes/archive/2026-12-23-add-voxel-modeling/verification.md#measured-results).
- [Model animation](../../openspec/specs/system-tween-motion/spec.md#requirement-model-clips-in-the-shared-animation-system) covers skeletal playback, controls and sockets. See the [editor workflow](../../openspec/specs/module-editor-launcher/spec.md#requirement-shared-3d-animation-workspace) and [verification results](../../openspec/changes/archive/2026-12-23-add-model-animation-authoring/verification.md#measured-results).

## Feature Modules

| Specification                                                                              | OpenSpec ID                  |
| ------------------------------------------------------------------------------------------ | ---------------------------- |
| [Editor & Launcher UX](../../openspec/specs/module-editor-launcher/spec.md)                | `module-editor-launcher`     |
| [Content Browser & Asset Pipeline](../../openspec/specs/module-content-assets/spec.md)     | `module-content-assets`      |
| [Scene & Prefab Authoring](../../openspec/specs/module-scene-prefabs/spec.md)              | `module-scene-prefabs`       |
| [Multi-Target Build & Packaging](../../openspec/specs/module-build-packaging/spec.md)      | `module-build-packaging`     |
| [CLI, MCP & Agent-Native Tooling](../../openspec/specs/module-cli-mcp/spec.md)             | `module-cli-mcp`             |
| [Playtest, Replay & Sandbox Debugger](../../openspec/specs/module-playtest-replay/spec.md) | `module-playtest-replay`     |
| [Server, RPC & Storage](../../openspec/specs/module-server-rpc-storage/spec.md)            | `module-server-rpc-storage`  |
| [Localization & Data Tables](../../openspec/specs/module-localization-tables/spec.md)      | `module-localization-tables` |
| [Game Admin Console](../../openspec/specs/module-game-admin/spec.md)                       | `module-game-admin`          |

## Engine Components & Systems

| Specification                                                                                       | OpenSpec ID                    |
| --------------------------------------------------------------------------------------------------- | ------------------------------ |
| [ECS Core & Determinism](../../openspec/specs/system-ecs-determinism/spec.md)                       | `system-ecs-determinism`       |
| [Rendering & Cross-Backend Shaders](../../openspec/specs/system-rendering-shaders/spec.md)          | `system-rendering-shaders`     |
| [3D Rendering](../../openspec/specs/system-3d-rendering/spec.md)                                    | `system-3d-rendering`          |
| [Particle Programs](../../openspec/specs/system-particle-programs/spec.md)                          | `system-particle-programs`     |
| [Camera & Multi-Viewport](../../openspec/specs/system-camera-viewport/spec.md)                      | `system-camera-viewport`       |
| [Tilemap & Dual-Grid](../../openspec/specs/system-tilemap-dual-grid/spec.md)                        | `system-tilemap-dual-grid`     |
| [Physics2D](../../openspec/specs/system-physics2d/spec.md)                                          | `system-physics2d`             |
| [Physics3D](../../openspec/specs/system-physics3d/spec.md)                                          | `system-physics3d`             |
| [Audio & Spatial Mixing](../../openspec/specs/system-audio-mixing/spec.md)                          | `system-audio-mixing`          |
| [Input & Seat/Gamepad Management](../../openspec/specs/system-input-seats/spec.md)                  | `system-input-seats`           |
| [UI Primitives & Multi-Focus](../../openspec/specs/system-ui-focus/spec.md)                         | `system-ui-focus`              |
| [UI Kit Components](../../openspec/specs/system-ui-kit/spec.md)                                     | `system-ui-kit`                |
| [UI Reactivity](../../openspec/specs/system-ui-reactivity/spec.md)                                  | `system-ui-reactivity`         |
| [Tween & Motion](../../openspec/specs/system-tween-motion/spec.md)                                  | `system-tween-motion`          |
| [Save & Persistence](../../openspec/specs/system-save-persistence/spec.md)                          | `system-save-persistence`      |
| [Navigation, AI & Procedural Generation](../../openspec/specs/system-navigation-ai-procgen/spec.md) | `system-navigation-ai-procgen` |
