# table.row.insert

Inserts a new table row before/after an anchor row (or at the end) with initial column values.

## Input

- `file`: string.
- `id`: string.
- `values` (optional): object of any JSON value.
- `before` (optional): string.
- `after` (optional): string.

## Example

On the [sample project](sample-project.md):

```json
{
  "name": "table.row.insert",
  "input": {
    "file": "tables/weapons.csv",
    "id": "spoon",
    "after": "fork",
    "values": {
      "damage": 18
    }
  }
}
```
