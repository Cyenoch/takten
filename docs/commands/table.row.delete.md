# table.row.delete

Deletes a table row; guarded by EditSession reference and coverage checks.

## Input

- `file`: string.
- `id`: string.
- `allowIncompleteCoverage` (optional): boolean.

## Example

On the [sample project](sample-project.md):

```json
{
  "name": "table.row.delete",
  "input": {
    "file": "tables/weapons.csv",
    "id": "ladle"
  }
}
```
