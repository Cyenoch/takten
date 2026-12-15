# document.write

Creates, replaces or (with null) deletes a whole document, e.g. after its file changed on disk. One that is imported or that another document names cannot be deleted.

## Input

- `file`: string. Document file, e.g. scenes/room-1.scene.
- `document`: any JSON value.

## Example

On the [sample project](sample-project.md):

```json
{
  "name": "document.write",
  "input": {
    "file": "scenes/empty.scene",
    "document": {
      "entities": {}
    }
  }
}
```
