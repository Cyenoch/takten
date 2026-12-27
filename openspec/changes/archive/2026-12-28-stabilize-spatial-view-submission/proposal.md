# Stable spatial view submission

## Why

On a large map a fraction of the scene contributes to each view. The renderer
still visits the hidden hierarchy for every shadow, depth and color pass. A
camera passing several light cones can also link hundreds of WebGL programs
while the materials and shadow maps stay the same.

## What changes

- Submit the ordered visible roots of an ordinary spatial view to Three and
  stage picking from that same selection.
- Supply local point and spot lights without shadow maps as per-view data in
  WebGL2, retaining the existing light admission policy and physical response.
- Compare real color, depth-dependent effects, shadows, picks and first-use
  links while moving the camera across different light configurations.

## Impact

The affected capability is `system-3d-rendering`. Implementation belongs to
`@takten/render-pixi`. Existing scene documents and simulation data suffice.
