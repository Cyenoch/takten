# RootMotion2D

Component of @takten/animation.

On an animated entity: the `Transform2D` position and rotation tracks of one part do not move that part. How far
they went in the last step is here instead, for whatever moves the entity (`rootMotionOf`).

## Fields

- `part` (Root part): path of a part, or "" for none. Default: `""`. Edit in the source document. `AnimationPart.id` of the root; 0 is the animated entity itself.
- `x` (Last step move X): number. Default: `0`. System state. Read only. Written by the engine, in the space the root had at the start of the step.
- `y` (Last step move Y): number. Default: `0`. System state. Read only.
- `rotation`: number. Default: `0`. System state. Read only.

## Example

With the defaults:

```json
{
  "RootMotion2D": {}
}
```
