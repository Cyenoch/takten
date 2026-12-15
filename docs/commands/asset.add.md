# asset.add

Moves files that wait in .takten/files, e.g. uploads, into the assets folder. Never replaces a file.

## Input

- `files`: list of { from: string, to: string }, at least 1.

## Example

On the [sample project](sample-project.md):

```json
{
  "name": "asset.add",
  "input": {
    "files": [
      {
        "from": ".takten/files/3f2a/torch.png",
        "to": "assets/props/torch.png"
      }
    ]
  }
}
```
