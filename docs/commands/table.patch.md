# table.patch

Batch-inserts, updates, or deletes rows and columns in a table file in one atomic step.

## Input

- `file`: string. Table file, e.g. tables/weapons.csv.
- `upsert` (optional): object of object of any JSON value or null. Row id to column patches (`null` removes an optional column; missing row is inserted).
- `remove` (optional): list of string. Row ids to delete.

## Example

On the [sample project](sample-project.md):

```json
{
  "name": "table.patch",
  "input": {
    "file": "tables/weapons.csv",
    "upsert": {
      "fork": {
        "damage": 42
      }
    }
  }
}
```
