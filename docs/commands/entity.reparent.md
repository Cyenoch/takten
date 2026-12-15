# entity.reparent

Moves an entity under another parent, or to the top level with null.

## Input

- `file`: string. Document file, e.g. scenes/room-1.scene.
- `entity`: string. Stable id in that document, e.g. door-1 or slime-a/eye; an instance stands for its root.
- `parent`: string or null.
- `keepGlobal` (optional): boolean. Keep its place in the world; otherwise its local transform stays as it is.

## Example

On the [sample project](sample-project.md):

```json
{
  "name": "entity.reparent",
  "input": {
    "file": "scenes/room.scene",
    "entity": "flame",
    "parent": "slime/eye",
    "keepGlobal": true
  }
}
```
