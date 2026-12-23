# JointBodyA3D

Relation of @takten/physics3d.

First body of a joint. Removing either endpoint retires the joint.

It needs a target.

## Fields

- `target`: id of an entity, or null. Default: `null`. Edit in the source document.

## Example

```json
{
  "JointBodyA3D": {
    "target": "door"
  }
}
```
