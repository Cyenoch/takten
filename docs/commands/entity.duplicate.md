# entity.duplicate

Copies entities with everything below them next to the originals. A prefab instance stays an instance.

## Input

- `file`: string. Document file, e.g. scenes/room-1.scene.
- `entities`: list of string, at least 1.

## Example

On the [sample project](sample-project.md):

```json
{
  "name": "entity.duplicate",
  "input": {
    "file": "scenes/room.scene",
    "entities": ["lamp"]
  }
}
```
