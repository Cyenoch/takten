# Squash2D

Component of @takten/sprite.

Presses the picture of the entity and of everything below it (`ChildOf`) flat around the entity's origin, and lets
it spring back. What gets lower gets as much wider. Transforms, colliders and everything else in the simulation never
see it. Removes itself when it has come to rest.

## Fields

- `value`: number from -0.4 to 0.4. Default: `0`. 0.2 is a fifth lower, -0.2 a fifth taller. The picture stops at 0.4 both ways.
- `velocity`: number. Default: `0`. `value` per second.
- `frequency`: number of at least 0 in Hz. Default: `7`. Swings per second. 0 has no spring: `value` stays what a clip or tween makes it.
- `damping`: number of at least 0. Default: `0.3`. 0 swings for ever, 1 comes to rest without swinging past.

## Example

With the defaults:

```json
{
  "Squash2D": {}
}
```
