# data.set

Sets one value of a data file such as a tile set, or removes it when `value` is left out. Pass `expected` for conditional writes.

## Input

- `file`: string. Data file, e.g. effects/sparks.particle.json.
- `path`: list of string, at least 1. Keys from the top; the index for a list item. To add or remove items, set the list.
- `value` (optional): any JSON value.
- `expected` (optional): { kind: `"absent"` } or { kind: `"value"`, value: any JSON value }.

## Example

On the [sample project](sample-project.md):

```json
{
  "name": "data.set",
  "input": {
    "file": "effects/sparks.particle.json",
    "path": ["count"],
    "value": 20
  }
}
```
