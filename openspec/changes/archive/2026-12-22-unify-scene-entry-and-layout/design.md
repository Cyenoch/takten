# Design

## Context

`packages/tools/host/src/project.ts` validates `startScene` as a file and checks its main-package placement. `packages/tools/build/src/runtime/createGameApp.ts` passes the requested file to `configure` and enters that file after providing layouts. `packages/scene/src/defineScene.ts` and `packages/scene/src/scenes.ts` already support definitions, screens, hook scopes, registered identity and encoded parameters. Lampwright uses the presence of `GameStart.scene` to choose between title and room.

## Goals / Non-Goals

Give every host the same answer to “what did the user ask to start?” and “which behavior and assets should run?”. Keep the existing typed transition and layout APIs. Dynamic gameplay-only registrations can remain private to a running App. General code discovery and parameter expression evaluation are outside scope.

## Decisions

### Make the target explicit before configuring the game

Use a project launch request with intent `project` or `direct`. Resolve the project default only for the former. The proposed `startScene` configuration accepts its existing path string or a definition object such as `{ "id": "battle", "params": { "difficulty": 2 } }`. A file always identifies a layout. A definition ID always selects behavior. The resolved descriptor retains intent, target kind, ID or path, canonical parameters and optional layout origin.

Expose launchable definitions as a named list from the game entry using the same `defineScene` objects registered with the runtime. Derive a serializable catalog in the build from this export. Register these definitions through the existing scene library before entry. Identity-equal registration is idempotent. Reject distinct duplicate definitions and collisions across the existing numeric ID space, including file keys. Dynamic registrations continue to work for in-game transitions.

Type parameters disappear at runtime. A definition accepting external arguments supplies a declarative parameter decoder from which the tools obtain constraints. Validate at the entry boundary, use the existing scene parameter encoding and size limits and record canonical bytes. Parameterless targets reject unexpected input. Preserve the typed in-game API. Fail before changing the active scene or loading a partially selected mode.

### Give hosts a common invocation

| Request                                 | Configuration sees                            | Runtime activates                                         |
| --------------------------------------- | --------------------------------------------- | --------------------------------------------------------- |
| Start project                           | Normal startup, no direct-scene request       | Resolved project default                                  |
| Play explicit path                      | Existing `GameStart.scene` path               | Layout and declared overlays                              |
| Play definition                         | Typed direct target with validated parameters | Definition, optional layout, hooks and screen             |
| Ask for a mode associated with a layout | Resolve the choice first                      | The selected definition, or an explicitly selected layout |

Keep a layout-only action available for files. The mode action selects the sole association or lists choices when multiple exist. CLI and MCP receive the same selection diagnostics. An implicit reverse lookup from layout to definition would bind behavior to a file rename and choose incorrectly for shared layouts. A duplicated runtime registry in the project manifest would drift from code.

### Preserve deterministic activation

`@takten/scene` owns identity resolution, scope lifetime, parameter encoding and existing `SceneInput` transitions. `@takten/tools-host` decodes project settings. `@takten/build` resolves the catalog and target dependencies for startup, tests, headless runs, web and packaged builds. Use target identity for activation and layout origin for loading and dependency checks, including embedded compiled layouts. Own host setup in the build scope. Do not execute lifecycle hooks during catalog extraction.

Provide the launch descriptor to run hashing and recording independently of the file label. Retain the existing requested-path interpretation for older recordings. Reproduction serialization is owned by `preserve-reproduction-fidelity`. A restore reconciles screens and scopes using saved identity and parameters, without repeating initial gameplay writes.

## Risks / Trade-offs

- A direct entry can bypass a title intentionally. Test both intents against the same Lampwright layout with the same seed.
- A code-only start can hit assumptions about a mandatory document. Exercise startup, asset lists, audit, dev reload, Editor selection and step-zero capture without a placeholder layout.
- A default layout in a delayed mini-game package can deadlock startup. Validate required files for Web, WeChat, Douyin and desktop before packaging, retaining existing direct-play loading rules.

## Migration Plan

Keep path defaults and direct file calls valid. Introduce the definition selector through the shared launch path first, then the Editor and tools. Migrate a sample by naming its existing definition and explicitly selecting it. Validate duplicate identities and emit precise configuration paths. A project can revert to its previous path configuration while retaining its authored files. A code-only entry requires a compatible host.
