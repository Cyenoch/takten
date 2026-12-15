# NavAgent

Component of @takten/navigation.

Walks an entity with a `Transform2D` to a goal. The entity must not have a `ChildOf` parent: its transform is
read as world coordinates.

## Fields

- `speed`: number of at least 0 in px/s. Default: `100`. World units per second.
- `radius`: number of at least 0 in px. Default: `0`. Body radius. Paths keep this far from walls, on a mesh up to the largest of `agentRadii`.
- `stopDistance`: number of at least 0 in px. Default: `0`. It has arrived when it sees the goal and is at most this far away.
- `acceleration`: number of at least 0 in px/s². Default: `0`. Most the velocity changes in a second, in units per second. 0: at once.
- `turnRate`: number of at least 0 in rad/s. Default: `0`. Most the direction of walking changes in a second, in radians; 4π is quick for a monster. 0: at once.
- `slowRadius`: number of at least 0 in px. Default: `0`. It slows down over this distance before `stopDistance`, to a tenth of its speed.
- `goalX`: number in px. Default: `0`.
- `goalY`: number in px. Default: `0`.
- `layers` (Walks on): names from the project's `navigation` list, separated by spaces. Default: index 0. Bits of the area and link layers it may use.
- `mode`: one of `"flow"` (Shared flow field), `"path"` (Own path). Default: `"path"`. `NAV_PATH` or `NAV_FLOW`.
- `status`: one of `"arrived"`, `"idle"`, `"link"` (Crossing a link), `"moving"`, `"unreachable"`. Default: `"idle"`. `NAV_IDLE`, `NAV_MOVING`, `NAV_ARRIVED`, `NAV_UNREACHABLE` or `NAV_LINK`.
- `partial` (Goes as near as possible): true or false. Default: `true`. With no way to the goal: walk to the closest point there is a way to, instead of waiting.
- `moveTransform` (Moves the entity itself): true or false. Default: `true`. Off: only `vx` / `vy` are written. `navigationPhysics2d` moves bodies and characters with them, or do it yourself. Then set a `stopDistance`.
- `vx` (Velocity X): number in px/s. Default: `0`. Only systems write it. Velocity of this step, in world units per second.
- `vy` (Velocity Y): number in px/s. Default: `0`. Only systems write it.
- `driven`: true or false. Default: `false`. Only systems write it. `navigationPhysics2d` moves its body, which has to stop when the agent does.
- `link` (Link being crossed): id of an entity, or null. Default: `null`. Only systems write it. The link it is crossing, and where that ends. When the link goes, the agent looks for a way from where it is.
- `linkX`: number. Default: `0`. Only systems write it.
- `linkY`: number. Default: `0`. Only systems write it.
- `linkManual`: true or false. Default: `false`. Only systems write it.
- `cornerX`: object with up to 8 items in the order of their keys, each: number. Default: empty. Only systems write it. Path points before the end. `cornerLink` is the link that leads to a point.
- `cornerY`: object with up to 8 items in the order of their keys, each: number. Default: empty. Only systems write it.
- `cornerLink`: object with up to 8 items in the order of their keys, each: id of an entity, or null. Default: empty. Only systems write it.
- `cornerCount`: integer from 0 to 255. Default: `0`. Only systems write it.
- `corner`: integer from 0 to 255. Default: `0`. Only systems write it. Point it is walking to; `cornerCount` means the end.
- `pathPartial`: true or false. Default: `false`. Only systems write it. The path ends at (endX, endY) because the goal cannot be reached.
- `pathCut`: true or false. Default: `false`. Only systems write it. The path was longer than an agent remembers: search again at (endX, endY).
- `endX`: number. Default: `0`. Only systems write it.
- `endY`: number. Default: `0`. Only systems write it.
- `pathNone`: true or false. Default: `true`. Only systems write it. There is no path: the last search found none, or there was no search.
- `pathLeft`: number. Default: `0`. Only systems write it. Cost from (endX, endY) to the goal, for a path that was cut.
- `searchAt`: integer of at least 0. Default: `0`. Only systems write it. Step in which to search again, or 0. Later when it can wait.
- `pathStart`: number. Default: `-1`. Only systems write it. What the last search was for: start cell, goal and body.
- `pathGoalX`: number. Default: `0`. Only systems write it.
- `pathGoalY`: number. Default: `0`. Only systems write it.
- `pathLayers`: integer of at least 0. Default: `0`. Only systems write it.
- `pathRadius`: number. Default: `0`. Only systems write it.
- `flowNode`: number. Default: `-1`. Only has an effect if `mode` is `"flow"`. Only systems write it. Mesh point it is walking to in `NAV_FLOW` mode.
- `flowing`: true or false. Default: `false`. Only has an effect if `mode` is `"flow"`. Only systems write it. It follows a flow field, straight to (endX, endY).

## Example

From the preset Agent (`navigation/agent`):

```json
{
  "Transform2D": {},
  "NavAgent": {}
}
```
