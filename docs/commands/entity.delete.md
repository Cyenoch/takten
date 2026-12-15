# entity.delete

Deletes an entity or a prefab instance, with everything parented to it.

## Input

- `file`: string. Document file, e.g. scenes/room-1.scene.
- `entity`: string. Stable id in that document, e.g. door-1 or slime-a/eye; an instance stands for its root.

## Example

On the [sample project](sample-project.md):

```json
{
  "name": "entity.delete",
  "input": {
    "file": "scenes/room.scene",
    "entity": "lamp"
  }
}
```
