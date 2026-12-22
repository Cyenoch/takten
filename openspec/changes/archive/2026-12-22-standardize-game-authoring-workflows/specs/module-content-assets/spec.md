# Spec Delta

## ADDED Requirements

### Requirement: Authoritative authoring sources and runtime state

TypeScript SHALL define components, systems, scene lifecycle and gameplay rules. TSX SHALL own screen structure. Structured documents SHALL own editable content. Each authored value SHALL have one source at each declared override level. Editor, CLI, MCP and authoring scripts SHALL submit structured edits through the same validated commands. Builds and previews SHALL derive initial ECS state from equivalent inputs.

#### Scenario: Change behavior and placement independently

- **WHEN** an author moves a prefab instance, a developer changes a movement rule and an agent adjusts a table entry
- **THEN** each edit changes only its owning sources and declared references, the compiled game reflects all three edits and equivalent seeded builds agree at the first simulation step.

#### Scenario: Resolve multiple contributors

- **WHEN** a prefab overrides a component default and a scene instance supplies a local override
- **THEN** the nearest explicit override wins, removing it reveals the inherited value and conflicting declarations at one level produce a located error.

#### Scenario: Inspect runtime state and regenerate content

- **WHEN** a system changes a live value and the developer stops play without promoting any experiment
- **THEN** rebuilding from the same sources reproduces the authored start, and regenerated outputs and cached World state cannot overwrite source files.

### Requirement: Identify the editable source for game content

Content discovery SHALL identify each item's kind, owning source and allowed editing route. It SHALL distinguish TypeScript behavior and TSX screens, scenes, prefab defaults and instance overrides, typed tables, module-owned assets, derived files and live simulation values. Derived outputs SHALL point to their inputs and regeneration action.

#### Scenario: Choose where to change a value

- **WHEN** a user inspects a prefab occurrence, a table-backed value, a TSX screen and a compiled document
- **THEN** the available actions lead to the local override or prefab source, the typed table, the TSX source and the source document respectively
- **AND** the derived file offers regeneration and the runtime view identifies values that require explicit promotion.

#### Scenario: A plugin owns a content format

- **WHEN** a plugin registers an editable asset with its own validation and commands
- **THEN** the Editor and agent identify the same owner and edit route, and an invalid edit reports the source asset and field without creating a second representation.
