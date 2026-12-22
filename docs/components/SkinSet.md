# SkinSet

Component of @takten/animation.

The look of an animated entity: textures, anchors and meshes of its parts. Change `set` at any time; what plays goes
on. A part that a set does not name stays as it is, so sets to choose from name the same parts.

## Fields

- `set`: path of a skinSet, or "" for none. Default: `""`. Edit in the source document. Handle from `Animations.skinSet`; 0 leaves everything as it is.
- `shown`: path of a skinSet, or "" for none. Default: `""`. System state. Read only. Written by the engine: the one the parts have now. Set it to 0 after adding a part, to dress that one too.

## Example

With the defaults:

```json
{
  "SkinSet": {}
}
```
