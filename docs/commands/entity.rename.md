# entity.rename

Changes the id of an entity and every mention of it, in all documents.

## Input

- `file`: string. Document file, e.g. scenes/room-1.scene.
- `entity`: string. Stable id in that document, e.g. door-1 or slime-a/eye; an instance stands for its root.
- `to`: string. New id, without the part before the last /.

## Example

On the [sample project](sample-project.md):

```json
{
  "name": "entity.rename",
  "input": {
    "file": "scenes/room.scene",
    "entity": "lamp",
    "to": "torch"
  }
}
```
