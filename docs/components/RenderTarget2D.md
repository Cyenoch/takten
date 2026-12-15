# RenderTarget2D

Component of @takten/render.

Next to a `Camera2D`: the camera draws into a texture instead of onto the canvas. Any `Sprite`, material or
light can use the texture. Cameras that draw into textures run first, in the order of `Camera2D.order`.

## Fields

- `texture`: path of a texture, or "" for none. Default: `""`. Handle from `targetTexture`.
- `width`: integer of at least 1 in px. Default: `256`. In texture pixels; one of them is one logical pixel of the camera.
- `height`: integer of at least 1 in px. Default: `256`.
- `clearAlpha` (Background opacity): number from 0 to 1. Default: `1`. Opacity of the camera's clear colour. 0 keeps only what is drawn, e.g. to fade a group as one.
- `everyFrames` (Redraw every N frames): integer of at least 0. Default: `1`. 1 redraws every frame, 4 every fourth, 0 keeps the last picture.

## Example

With the defaults:

```json
{
  "RenderTarget2D": {}
}
```
