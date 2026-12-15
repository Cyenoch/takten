# entity.paste

Adds copied entities with new ids; references among them follow, references to others only within the same document.

## Input

- `file`: string. Document file, e.g. scenes/room-1.scene.
- `clipboard`: { file: string, entities: list of { id: string, parent?: string, source: object of any JSON value } }. What copyEntities returned, possibly for another document.
- `parent` (optional): string. Parent of the pasted entities; the top level without one.

## Example

On the [sample project](sample-project.md):

```json
{
  "name": "entity.paste",
  "input": {
    "file": "scenes/room.scene",
    "clipboard": {
      "file": "scenes/room.scene",
      "entities": [
        {
          "id": "lamp",
          "source": {
            "Transform2D": {
              "x": 40
            }
          }
        }
      ]
    }
  }
}
```
