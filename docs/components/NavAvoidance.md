# NavAvoidance

Component of @takten/navigation.

Makes a `NavAgent` steer around other agents that have this and around `NavObstacle`s.

## Fields

- `distance`: number of at least 0 in px. Default: `80`. How far it looks for others, in world units.
- `horizon` (Time ahead): number of at least 0 in s. Default: `0.8`. Seconds ahead it avoids collisions. Longer is smoother, shorter allows denser crowds.
- `maxNeighbors`: integer from 0 to 32. Default: `8`.
- `layers` (Own layers): names from the project's `navigation` list, separated by spaces. Default: index 0. Bits others use to find it, and bits of the others it avoids.
- `mask` (Avoids): names from the project's `navigation` list, separated by spaces. Default: index 0.
- `priority`: number. Default: `0`. Of two walking agents, the one with the lower priority gives way. Equals share the effort.

## Example

From the preset Crowd agent (`navigation/crowd-agent`):

```json
{
  "Transform2D": {},
  "NavAgent": {
    "mode": "flow",
    "radius": 6,
    "stopDistance": 24
  },
  "NavAvoidance": {}
}
```
