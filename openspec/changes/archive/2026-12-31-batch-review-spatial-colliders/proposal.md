# Proposal

## Why

Reimporting a set of models can leave multiple collision placements stale. Reviewing and applying them individually makes it hard to see their joint effect on a shared prefab and undo the refresh together.

## What Changes

- Review a selection of existing 3D collision recipes using their saved placements or explicit destinations. Keep the familiar per-recipe geometry and adjustment controls.
- Preview the combined effect and accept the reviewed edits as one ordinary command batch.
- Allow the same operation from the editor, CLI and MCP.

## Capabilities

### Modified Capabilities

- `module-scene-prefabs` — Apply several reviewed spatial placements together with the normal override and undo rules.
- `module-editor-launcher` — Review selected collision recipes together and inspect individual results.
- `module-cli-mcp` — Offer multi-recipe review and acceptance through the collision tools.

## Impact

Reuse the media collision planner, the edit session and the existing recipe format. Physics consumes the accepted geometry through its usual build path. Authors retain control over source selection, shape and approximation.
