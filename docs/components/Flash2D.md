# Flash2D

Component of @takten/sprite.

Replaces the colours of the entity and of everything below it (`ChildOf`) by one colour. `Sprite.tint` cannot: it
multiplies, so red stays red. What is transparent stays transparent. The nearest one above an entity counts.

## Fields

- `color`: color as "#rrggbb". Default: `"#ffffff"`. 0xRRGGBB.
- `amount`: number from 0 to 1. Default: `1`. 0 shows the picture, 1 only its silhouette in `color`.
- `seconds` (Duration): number of at least 0 in s. Default: `0`. Simulated seconds until the component removes itself, at full `amount` to the end. 0 stays.

## Example

With the defaults:

```json
{
  "Flash2D": {}
}
```
