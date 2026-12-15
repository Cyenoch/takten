# CopyTransform

Component of @takten/transform.

Writes this entity's transform into another entity every step, so that something stays on it without being its
child: a camera on a vehicle's seat, a weapon in a hand. Runs in `last`, after everything that moves entities.

Copies of copies arrive in the same step. Nothing happens while the target is null or has no `Transform2D`.

## Fields

- `target`: id of an entity, or null. Default: `null`.
- `position` (Copy position): true or false. Default: `true`.
- `rotation` (Copy rotation): true or false. Default: `true`.
- `scale` (Copy scale): true or false. Default: `true`.
- `global` (In world space): true or false. Default: `true`. The target ends up at the same place in the world. Off: its local values become the same numbers.

## Example

From the preset Copy transform (`transform/copy-transform`):

```json
{
  "Transform2D": {},
  "CopyTransform": {}
}
```
