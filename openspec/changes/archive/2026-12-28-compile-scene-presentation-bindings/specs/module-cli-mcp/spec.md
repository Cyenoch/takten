# Spec Delta

## ADDED Requirements

### Requirement: Domain-aware scene commands and generated references

CLI and MCP SHALL share the editor's domain, instance, stable part, component and field addressing for inspection, preflight and edits. Generated references SHALL distinguish simulation layouts and presentation parts. Runtime lookup SHALL distinguish missing, wrong-layout, expired-visit and destroyed sources from live identities.

#### Scenario: Edit the same field through different clients

- **WHEN** a client previews a nested visual override and the other applies it, reverts it, extracts a prefab and undoes the extraction on the same revision sequence
- **THEN** both clients resolve the same source and consequences, canonical bytes return on undo and a forbidden cross-domain edit creates no history entry

#### Scenario: Look up a typed part after re-entry

- **WHEN** generated code requests a visual-only ID as a game part or uses a saved layout lookup against another layout, an expired visit or a destroyed part
- **THEN** type checking rejects the wrong domain, optional runtime lookup returns absence and required lookup identifies the layout, instance and part

### Requirement: Allocating component reads in hot paths

Developer checks SHALL locate allocating `World.get` snapshot reads on simulation system, frame callback and repeated loop paths, including reads reached through helpers. CLI and MCP SHALL report the same source location and a suitable nonallocating alternative. Intentional snapshots retained by inspection tools SHALL remain valid.

#### Scenario: Compare a hot read with a retained inspection snapshot

- **WHEN** a project check encounters a system reading a field through a helper that calls `World.get`, a frame loop using the same pattern and a tool retaining a snapshot for later comparison
- **THEN** both clients identify the hot reads and suggest field or cursor access, and the inspection snapshot receives no hot-path diagnostic
- **AND** replacing the hot reads with `getField` removes those diagnostics
