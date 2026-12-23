# JointBodyB3D

Relation of @takten/physics3d.

Second body of a joint. Use a fixed body to anchor a joint to the world.

It needs a target.

## Fields

- `target`: id of an entity, or null. Default: `null`. Edit in the source document.

## Example

```json
{
  "JointBodyB3D": {
    "target": "door"
  }
}
```
