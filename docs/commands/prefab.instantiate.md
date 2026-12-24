# prefab.instantiate

Creates an instance of a prefab, optionally with overrides.

## Input

- `file`: string. Document file, e.g. scenes/room-1.scene.
- `entity`: string. New id of the instance.
- `prefab`: string. Prefab path without extension, e.g. prefabs/slime.
- `parent` (optional): string. Stable id in that document, e.g. door-1 or slime-a/eye; an instance stands for its root.
- `overrides` (optional): object of object of object of any JSON value. Stable part ID, then component and field. Use presentation.components on a mixed part.

## Example

On the [sample project](sample-project.md):

```json
{
  "name": "prefab.instantiate",
  "input": {
    "file": "scenes/room.scene",
    "entity": "slime-2",
    "prefab": "prefabs/slime"
  }
}
```
