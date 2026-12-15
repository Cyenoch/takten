# table.row.move

Moves a table row before or after another row by updating row order weights.

## Input

- `file`: string.
- `id`: string.
- `before` (optional): string.
- `after` (optional): string.

## Example

On the [sample project](sample-project.md):

```json
{
  "name": "table.row.move",
  "input": {
    "file": "tables/weapons.csv",
    "id": "ladle",
    "before": "fork"
  }
}
```
