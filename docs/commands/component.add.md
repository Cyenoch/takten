# component.add

Adds a component; fields that are not given have their defaults.

## Input

- `file`: string. Document file, e.g. scenes/room-1.scene.
- `entity`: string. Stable id in that document, e.g. door-1 or slime-a/eye; an instance stands for its root.
- `domain` (optional): one of `"game"`, `"presentation"`.
- `component`: string.
- `fields` (optional): object of any JSON value. Field values as documents write them: enum names, asset paths, entity ids.

## Example

On the [sample project](sample-project.md):

```json
{
  "name": "component.add",
  "input": {
    "file": "scenes/room.scene",
    "entity": "flame",
    "component": "Sprite",
    "fields": {
      "layer": "floor"
    }
  }
}
```
