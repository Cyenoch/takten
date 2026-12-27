# NavAgent3D

Component of @takten/navigation.

Attach to a root Transform3D. Positions refer to the foot of the agent.

## Fields

- `drive` (Drive character motor): true or false. Default: `false`. Claim CharacterMotor3D on each new destination. Otherwise read vx and vz.
- `layers` (Own layers): names from the project's `navigation` list, separated by spaces. Default: index 0.
- `mask` (Avoids): names from the project's `navigation` list, separated by spaces. Default: all.
- `priority` (Avoidance priority): integer. Default: `0`.
- `horizon` (Time ahead): number of at least 0 in s. Default: `0.8`.
- `footOffset`: number in m. Default: `0`.
- `speed`: number of at least 0 in m/s. Default: `3`.
- `acceleration`: number of at least 0 in m/s². Default: `15`.
- `turnRate`: number of at least 0 in rad/s. Default: `8`.
- `stopDistance`: number of at least 0 in m. Default: `0.08`.
- `partial` (Allow partial paths): true or false. Default: `false`.
- `continuation` (Continue long routes): true or false. Default: `false`. Keep the proven route beyond the active corridor in the room's suffix budget.
- `suffixHead` (First suffix slot): integer from 0 to 65535. Default: `0`. System state. Read only.
- `suffixCount` (Retained entries): integer from 0 to 65535. Default: `0`. System state. Read only.
- `suffixRequired` (Slots requested): integer of at least 0. Default: `0`. System state. Read only.
- `suffixAvailable` (Free slots at request): integer from 0 to 65535. Default: `0`. System state. Read only.
- `refill` (Refill pending): true or false. Default: `false`. System state. Read only.
- `goalX`: number in m. Default: `0`. System state. Read only.
- `goalY`: number in m. Default: `0`. System state. Read only.
- `goalZ`: number in m. Default: `0`. System state. Read only.
- `goalFloor`: integer. Default: `-1`. System state. Read only.
- `yieldTo`: id of an entity, or null. Default: `null`. System state. Read only.
- `bayX` (Passing bay X): number in m. Default: `0`. System state. Read only.
- `bayZ` (Passing bay Z): number in m. Default: `0`. System state. Read only.
- `wait` (Wait steps): integer from 0 to 65535. Default: `0`. System state. Read only.
- `generation` (Request number): number. Default: `0`. System state. Read only.
- `motor` (Motor claim): number. Default: `0`. System state. Read only.
- `retries`: integer from 0 to 65535. Default: `0`. System state. Read only.
- `stalled` (Stalled steps): integer from 0 to 65535. Default: `0`. System state. Read only.
- `remaining` (Distance at last progress): number in m. Default: `0`. System state. Read only.
- `status`: one of `"ambiguous"`, `"arrived"`, `"blocked"`, `"capacity"`, `"idle"`, `"invalid"`, `"outside"`, `"partial"`, `"pending"`, `"traversing"`, `"unreachable"`, `"walking"`. Default: `"idle"`. System state. Read only.
- `resource` (Resource exhausted): one of `"corridor"`, `"expansions"`, `"frontier"`, `"none"`, `"suffix"`. Default: `"none"`. System state. Read only.
- `vx` (Desired velocity X): number in m/s. Default: `0`. System state. Read only.
- `vz` (Desired velocity Z): number in m/s. Default: `0`. System state. Read only.
- `floor` (Current floor): integer. Default: `-1`. System state. Read only.
- `corner` (Current corner): integer from 0 to 255. Default: `0`. System state. Read only.
- `count` (Corner count): integer from 0 to 255. Default: `0`. System state. Read only.
- `length` (Corridor polygon count): integer from 0 to 255. Default: `0`. System state. Read only.
- `incomplete` (Incomplete path): true or false. Default: `false`. System state. Read only.
- `cost` (Path cost): number. Default: `0`. System state. Read only.
- `polygons` (Corridor polygons): object with up to 32 items in the order of their keys, each: number. Default: empty. System state. Read only.
- `xs` (Corner X): object with up to 32 items in the order of their keys, each: number in m. Default: empty. System state. Read only.
- `ys` (Corner Y): object with up to 32 items in the order of their keys, each: number in m. Default: empty. System state. Read only.
- `zs` (Corner Z): object with up to 32 items in the order of their keys, each: number in m. Default: empty. System state. Read only.
- `crossings` (Crossing links): object with up to 32 items in the order of their keys, each: integer. Default: empty. System state. Read only.

## Example

With the defaults:

```json
{
  "NavAgent3D": {}
}
```
