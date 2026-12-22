# Design

## Context

Takten already has a document compiler, ECS runtime, commands and a project session. The default `blank` template and its siblings are produced by `packages/tools/cli/src/newProject.ts`. Project docs load the registry in `packages/tools/cli/src/commands/docs.ts`. The session catalog and generated types expose overlapping parts of that registry. The main design problem is deciding which value wins when these tools meet.

The working scale is one local project, an Editor and concurrent automation clients. Start with the existing TypeScript 7.1.2, Bun 1.5.0 and Effect 4.2.0 toolchain in `package.json`. The first reference path is a small playable project plus Lampwright's two rooms. A larger scene should retain the existing incremental-edit behavior for 4,000 entities.

## Goals / Non-Goals

Make a change easy to locate, preview, verify and undo from either a human or an agent interface. Authors retain direct control over algorithms, composition, procedural generation and system scheduling. The visual tools own spatial manipulation and inspection.

Out of scope are arbitrary TypeScript-to-scene round trips, serialized gameplay scripts, a second UI document format, a new engine framework and a mandatory directory migration.

## Decisions

### Source ownership

| Author's intent                                                    | Authoritative input                                                      | How a change reaches the game                                                                             |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| Define a component, system, rule, transition or scene lifecycle    | TypeScript declarations and plugin composition                           | Register the definitions and run deterministic systems on the fixed step                                  |
| Design a screen or reusable UI behavior                            | TSX and its typed props                                                  | Mount via the screen or overlay host. Inspection can write supported static styles back to the TSX source |
| Place initial entities, assign parents or choose a prefab instance | `.scene` with stable IDs                                                 | Resolve the layout and compile to ECS data                                                                |
| Share a group of components or a subtree                           | `.prefab` and declared variants                                          | Resolve references. A preset supplies initial values when creating a free-form entity                     |
| Vary an occurrence                                                 | Explicit override on that instance or nested part                        | Revert reveals the next inherited value. Applying to a prefab is a reviewed shared edit                   |
| Tune repeated data or translate text                               | Typed CSV tables and message catalogs                                    | Consume generated bindings through the registered runtime services                                        |
| Author clips, cues, maps, paths, particles or other assets         | The owning module's document or source media                             | Use its registered data kind, validator and asset loader                                                  |
| Generate content                                                   | A reviewed one-time command result, or a generator with seed and options | Once materialized, editable content owns the result. A live generator owns its output until conversion    |
| Inspect a running game                                             | World, Arena and restorable services                                     | A sandbox edit becomes source only after explicit, eligible promotion                                     |
| Regenerate types, compiled documents or packed media               | The corresponding project inputs                                         | Regenerate derived outputs. Keep the authored inputs authoritative                                        |

A lamp illustrates the boundary. A TypeScript system decides when it lights. The prefab supplies a range of 520. A level places it at X 2352 and can override the range to 600. Changing the shared range to 560 leaves that instance at 600. The value of `Lamp.lit` belongs to the running simulation. Stopping a run never writes it into the prefab.

### Composition and conflict rules

1. Resolve component defaults, then base prefab, successive variant layers and explicit instance or part overrides, in that order. Resolve references by stable identity. An explicit override retains its intent even if a shared edit makes the values coincide. Reject cycles and contradictory assignments at one level.
2. Give a property one declared binding. A field referring to a table row stores its reference. Editing the row updates the table. A second cached literal cannot silently replace that binding. Code may consume a table directly without exposing a document property.
3. Author algorithms and source modules with normal code tools. Submit structured content changes as validated commands. A file saved externally enters through session reconciliation and document validation. Preserve disjoint changes and surface overlapping values for resolution. The existing TSX source adapter retains its narrow static write scope.
4. Compile the selected input set once per target using the same registry and resolver for full and incremental builds. Create initial entities, then let systems evolve the World. Runtime-only spawns have no implicit source location. An explicit creation or promotion must choose an authorable destination.

### Package responsibilities

| Owner                                                  | Responsibility and dependency direction                                                                                |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `@takten/ecs` and `@takten/core`                       | Data, deterministic execution, snapshots, phases and plugin composition                                                |
| `@takten/scene` and feature owners                     | Interpret authoring declarations, resolve content, compile layouts and provide scene lifecycle using runtime contracts |
| `@takten/commands`                                     | Validate and transform source documents through those owners                                                           |
| `@takten/session`                                      | Serialize project edits, resolve conflicts, keep history and expose project views over commands                        |
| `@takten/build`                                        | Consume project inputs, compile target-specific artifacts and create the game through the declared entry               |
| `@takten/editor` and `@takten/cli`                     | Adapt Editor, CLI and MCP requests to the same session and build capabilities                                          |
| `@takten/replay`, `@takten/report` and `@takten/debug` | Own recording and playback, portable failure evidence and inspection respectively                                      |

Tool composition passes immutable inputs to builds. Runtime imports remain portable for Web, WeChat, Douyin and desktop games. The Editor runs in the desktop shell or browser. Keep I/O and resource ownership in tool scopes, and preserve synchronous simulation and deterministic compilation paths.

### Starter and reference

Use the existing `blank` entry, its player and movement system. Extract the reusable authored object into a prefab. Demonstrate a second occurrence through an edit exercise without duplicating the player at startup. Put the scene registration in the project entry and keep reusable declarations in importable modules. Inline simple project metadata. Use `src/authoring.ts` for package entries, presets, migrations, data kinds and commands. Discovery alone does not schedule a system.

Generate the project view and working examples from actual registrations. Point the engine-wide `docs/llms.txt` index at the corresponding project discovery route. Keep project-specific inventories out of global documentation. A new supported asset kind adds its ownership and commands at registration. An absent mapper yields a clear reason instead of an invented source jump.

A source-only scene representation would require reconstructing arbitrary code during visual edits. Moving system logic into content would require a second behavior language. Separate ownership lets an agent refactor ordinary TypeScript and submit small semantic content edits with the same validation as the Inspector.

### Implementation order across proposals

Review this architecture first. The table records shipping prerequisites. Each named change owns its detailed requirements. Rows with satisfied prerequisites can proceed independently.

| Change                                    | Requires                                                               | First observable result                                  |
| ----------------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------- |
| `unify-scene-entry-and-layout`            | Independent                                                            | Starting a mode runs its hooks once                      |
| `unify-component-authoring-contracts`     | Independent                                                            | The same field edit receives the same verdict everywhere |
| `bind-tools-to-project-snapshots`         | Independent                                                            | An unsaved change appears in the next attached run       |
| `repair-replay-seek-and-live-handoff`     | Independent                                                            | Rewind to zero and request another scene successfully    |
| `standardize-game-authoring-workflows`    | Scene entry and field contracts                                        | A new project demonstrates this architecture             |
| `explain-content-and-edit-impact`         | Field contracts and project snapshots                                  | A prefab preview identifies seven affected lights        |
| `support-transactional-authoring-scripts` | Field contracts and project snapshots                                  | Place objects, edit by hand and safely repeat            |
| `separate-replay-from-takeover`           | Seek and live handoff                                                  | Watch a suffix twice or take control and return          |
| `preserve-reproduction-fidelity`          | Scene entry, field contracts, project snapshots and protected playback | Editor and CLI reproduce the same edited attempt         |
| `redesign-playback-controls`              | Protected playback and reproduction fidelity                           | The viewport exposes only truthful actions and recovery  |
| `expose-replay-debugging-to-agents`       | Reproduction fidelity                                                  | A tool locates a difference and checks a candidate fix   |

### Integrated acceptance path

After the related changes land, use Lampwright to inspect a shared range, preview its seven effective edits and commit on the reviewed revision. Move one lamp without saving. Check the new position in an attached run, compare with the saved run and undo the move. Record a normal launch, inspect earlier steps, try a different action and return. Export the selected attempt before discarding it. Reopen it in a clean matching host, locate a changed field and verify its hash coverage through the CLI. Repeat the placement exercise with the script and map fixtures. These checks join the individual acceptance scenarios without coupling the starter release to all downstream work.

## Risks / Trade-offs

- A template can grow into an encyclopedic sample. Keep the default exercise small. Use `action-2d`, `fullstack-rpc`, Lampwright and Mapmaker for specialized demonstrations.
- Handwritten references drift. Check executable examples against the same loaded catalog, refresh generated output and run the project from a clean copy.
- Games may use pure code for their whole layout. Expose their declared parameters and runtime inspection. Materializing content requires explicit author intent.

## Migration Plan

Publish the ownership guidance and align starter output after the two foundation contracts are available. Refresh existing examples and project references through their normal generation commands. Existing projects adopt conventions incrementally. Reverting the starter and generator changes affects future scaffolds and reference generation only. Each dependent change owns its persisted format and migration tests.
