# Baked directional visibility

## Why

Roofs stop shading indoor receivers beyond the real-time shadow range. Extending that range spends moving-camera shadow resolution and introduces more caster submissions. Fixed architecture and a fixed sun direction allow offline occlusion.

## What changes

An optional directional-light depth field supplies visibility outside the live shadow budget. The same lossless texture array, geometric projection and distance transition serve desktop GL, GPU and native renderers. Existing lights use their current paths by default.

## Impact

Graphics authoring and render backends consume the field. The project bakes fixed casters from the same resolved placement and geometry as its terrain. Physics and scene simulation are independent of these pixels.
