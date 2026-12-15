# asset.rename

Renames or moves a file or folder of the project, also scenes and prefabs, and every reference in documents and data files. Code is not changed; `codeUses` finds the lines.

## Input

- `from`: string. File or folder, relative to the project, e.g. assets/slime.png.
- `to`: string. Its new path, e.g. assets/enemies/slime.png.

## Example

On the [sample project](sample-project.md):

```json
{
  "name": "asset.rename",
  "input": {
    "from": "prefabs/slime.prefab",
    "to": "prefabs/blob.prefab"
  }
}
```
