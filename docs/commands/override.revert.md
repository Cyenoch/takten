# override.revert

Drops what an instance changes about an entity of its prefab: one field, one component, or everything. Also clears orphaned overrides.

## Input

- `file`: string. Document file, e.g. scenes/room-1.scene.
- `entity`: string. Stable id in that document, e.g. door-1 or slime-a/eye; an instance stands for its root.
- `domain` (optional): one of `"game"`, `"presentation"`.
- `component` (optional): string.
- `field` (optional): string.

## Example

On the [sample project](sample-project.md):

```json
{
  "name": "override.revert",
  "input": {
    "file": "scenes/room.scene",
    "entity": "slime/eye"
  }
}
```
