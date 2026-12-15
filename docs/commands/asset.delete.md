# asset.delete

Moves a picture, sound or other file of the assets folder to .takten/files, where undo finds it. Refused while a document or data file names it, in the editor or on disk.

## Input

- `file`: string. E.g. assets/props/torch.png.
- `to`: string. Any new path, e.g. .takten/files/9c1d/torch.png.

## Example

On the [sample project](sample-project.md):

```json
{
  "name": "asset.delete",
  "input": {
    "file": "assets/old.png",
    "to": ".takten/files/9c1d/old.png"
  }
}
```
