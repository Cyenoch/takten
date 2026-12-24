# entity.create

Creates an entity from a preset, from the given components, or both.

## Input

- `file`: string. Document file, e.g. scenes/room-1.scene.
- `entity`: string. New id; slime-a/hat adds an entity to the instance slime-a.
- `parent` (optional): string. Stable id in that document, e.g. door-1 or slime-a/eye; an instance stands for its root.
- `domain` (optional): one of `"game"`, `"presentation"`.
- `presentation` (optional): { components: object of object of any JSON value }.
- `preset` (optional): string. Preset id, e.g. sprite/sprite; a child of it becomes <entity>-<child>.
- `components` (optional): object of object of any JSON value. Added to those of the preset; their fields win over the preset's.

## Example

On the [sample project](sample-project.md):

```json
{
  "name": "entity.create",
  "input": {
    "file": "scenes/room.scene",
    "entity": "door",
    "components": {
      "Transform2D": {
        "x": 200
      }
    }
  }
}
```
