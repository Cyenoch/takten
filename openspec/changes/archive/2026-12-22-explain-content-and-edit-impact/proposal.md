# Explain a value and preview who a change will affect

## Why

A prefab edit can touch one file and change seven lights in two scenes. A file list alone cannot tell the author which lamp retains its override or where a number came from.

## What Changes

- Trace a resolved field through defaults, nested prefabs, variants and local overrides. Show the source to edit and the result of reverting.
- Extend command preview with effective changes, protected overrides and unresolved references on the same revision.
- Let the Inspector, CLI and MCP navigate these results with stable identities, bounded output and explicit completeness.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `module-cli-mcp` Expose bounded value and impact queries through the session.
- `module-scene-prefabs` Describe provenance and the resolved effect of a proposed edit.
- `module-editor-launcher` Make inherited values and affected instances actionable in the Inspector.

## Impact

Extends the existing scene resolver, command preview, dependency traversal and Inspector. No additional source document or persistent index is required.

Requires `unify-component-authoring-contracts` and `bind-tools-to-project-snapshots`.
