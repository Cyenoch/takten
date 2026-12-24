# component.set

Sets fields of a component. On a prefab instance this stores overrides, and drops those equal to the prefab.

## Input

- `file`: string. Document file, e.g. scenes/room-1.scene.
- `entity`: string. Stable id in that document, e.g. door-1 or slime-a/eye; an instance stands for its root.
- `domain` (optional): one of `"game"`, `"presentation"`.
- `component`: string.
- `fields`: object of any JSON value. Field values as documents write them: enum names, asset paths, entity ids.

## Example

On the [sample project](sample-project.md):

```json
{
  "name": "component.set",
  "input": {
    "file": "scenes/room.scene",
    "entity": "slime/eye",
    "component": "Transform2D",
    "fields": {
      "x": 3
    }
  }
}
```
