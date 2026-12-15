# prefab.makeLocal

Turns a prefab instance into plain entities with the same values, no longer linked to the prefab.

## Input

- `file`: string. Document file, e.g. scenes/room-1.scene.
- `entity`: string. Id of the instance.

## Example

On the [sample project](sample-project.md):

```json
{
  "name": "prefab.makeLocal",
  "input": {
    "file": "scenes/room.scene",
    "entity": "slime"
  }
}
```
