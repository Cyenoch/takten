# table.row.rename

Renames a table row primary key and atomically updates all cross-table col.ref references in the session.

## Input

- `file`: string.
- `from`: string.
- `to`: string.
- `allowIncompleteCoverage` (optional): boolean.

## Example

On the [sample project](sample-project.md):

```json
{
  "name": "table.row.rename",
  "input": {
    "file": "tables/weapons.csv",
    "from": "ladle",
    "to": "spatula"
  }
}
```
