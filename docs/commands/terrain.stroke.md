# terrain.stroke

Sculpts or paints one stroke in terrain-local metres.

## Input

- `file`: string. Project-relative .terrain.json file.
- `stroke`: { mode: one of `"raise"`, `"lower"`, `"level"`, `"smooth"`, `"paint"`, `"density"`, shape?: one of `"circle"`, `"square"`, radius: number, strength: number from 0 to 1, points: list of { x: number, z: number, start?: `true` }, at least 1, at most 16384, color?: integer from 0 to 16777215, density?: number from 0 to 1, height?: number, bounds?: { x: integer of at least 0, z: integer of at least 0, endX: integer of at least 0, endZ: integer of at least 0 } }. Points and the positive radius use local metres. Set start to true on a point to begin a disconnected line. A circle is the default. Strength sets the rise or drop in metres, or the blend fraction. Level uses the first point unless height is given. Paint uses 0xRRGGBB sRGB with white as the default. Density blends toward the density value (default 1). Set density to 0 to erase. Bounds are inclusive vertex indices.

## Example

```json
{
  "name": "terrain.stroke",
  "input": {
    "file": "assets/terrain/ridge.terrain.json",
    "stroke": {
      "mode": "raise",
      "radius": 2,
      "strength": 0.5,
      "points": [
        {
          "x": -1,
          "z": 0
        },
        {
          "x": 1,
          "z": 0
        }
      ]
    }
  }
}
```
