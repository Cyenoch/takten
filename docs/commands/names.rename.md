# names.rename

Replaces a name of one of the project's lists, e.g. a layer, in every document. Rename it in the code first.

## Input

- `names`: string. The list, e.g. layer.
- `from`: string.
- `to`: string. A name the list has now.

## Example

On the [sample project](sample-project.md):

```json
{
  "name": "names.rename",
  "input": {
    "names": "layer",
    "from": "ground",
    "to": "floor"
  }
}
```
