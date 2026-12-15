# prefab.extract

Saves an entity with everything below it as a new prefab and puts an instance of it in its place.

## Input

- `file`: string. Document file, e.g. scenes/room-1.scene.
- `entity`: string. An entity at the top of the document, not a prefab instance.
- `prefab`: string. Path of the new prefab without extension, e.g. prefabs/torch.

## Example

On the [sample project](sample-project.md):

```json
{
  "name": "prefab.extract",
  "input": {
    "file": "scenes/room.scene",
    "entity": "lamp",
    "prefab": "prefabs/lamp"
  }
}
```
