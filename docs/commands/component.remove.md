# component.remove

Removes a component. On a prefab instance the prefab keeps it.

## Input

- `file`: string. Document file, e.g. scenes/room-1.scene.
- `entity`: string. Stable id in that document, e.g. door-1 or slime-a/eye; an instance stands for its root.
- `domain` (optional): one of `"game"`, `"presentation"`.
- `component`: string.

## Example

On the [sample project](sample-project.md):

```json
{
  "name": "component.remove",
  "input": {
    "file": "scenes/room.scene",
    "entity": "lamp",
    "component": "Sprite"
  }
}
```
