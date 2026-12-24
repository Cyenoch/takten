# override.apply

Moves overridden fields of an instance into its prefab, so every instance gets them.

## Input

- `file`: string. Document file, e.g. scenes/room-1.scene.
- `entity`: string. Stable id in that document, e.g. door-1 or slime-a/eye; an instance stands for its root.
- `domain` (optional): one of `"game"`, `"presentation"`.
- `component`: string.
- `field` (optional): string.

## Example

On the [sample project](sample-project.md):

```json
{
  "name": "override.apply",
  "input": {
    "file": "scenes/room.scene",
    "entity": "slime/eye",
    "component": "Transform2D",
    "field": "x"
  }
}
```
