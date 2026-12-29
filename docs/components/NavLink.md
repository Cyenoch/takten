# NavLink

Component of @takten/navigation.

A way between two points of the map that are not connected by walking: a jump, a ladder, a teleporter.

## Fields

- `startX`: number in px. Default: `0`. Local to its transform, or world coordinates without one.
- `startY`: number in px. Default: `0`.
- `startFloor`: integer from 0 to 65535. Default: `0`. Grid floor at the start of the crossing.
- `endX`: number in px. Default: `0`.
- `endY`: number in px. Default: `0`.
- `endFloor`: integer from 0 to 65535. Default: `0`. Grid floor at the end of the crossing.
- `bidirectional`: true or false. Default: `true`.
- `enabled`: true or false. Default: `true`.
- `layers`: names from the project's `navigation` list, separated by spaces. Default: index 0.
- `enterCost`: number of at least 0. Default: `0`. Path cost of using it, in world units of normal ground, plus `travelCost` per unit of its length.
- `travelCost` (Cost per unit of length): number of at least 0. Default: `1`.
- `snap` (Snap distance): number of at least 0 in px. Default: `16`. Its ends connect to the closest point of the map within this distance.
- `manual` (Crossed by the game): true or false. Default: `false`. Agents wait with the status `NAV_LINK` until the game calls `completeLink` and moves them.

## Example

From the preset Link (`navigation/link`):

```json
{
  "Transform2D": {},
  "NavLink": {
    "endX": 64
  }
}
```
