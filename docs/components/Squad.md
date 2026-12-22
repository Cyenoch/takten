# Squad

Component of @takten/ai.

Agents that share a limit on attacks. It may be the target itself: everybody who attacks this one.

## Fields

- `melee` (Melee attackers at once): integer from 0 to 255. Default: `1`. How many members may have a turn at once.
- `ranged` (Ranged attackers at once): integer from 0 to 255. Default: `1`.
- `interval` (Steps between turns): integer from 0 to 65535. Default: `0`. Steps from one turn given to the next.
- `limit` (Longest turn in steps): integer from 1 to 65535. Default: `300`. A turn ends after this many steps, whatever its holder is doing.
- `nextTurn`: integer of at least 0. Default: `0`. System state. Read only. Step from which the next turn may be given. Written by the engine.
- `boardId`: integer of at least 0. Default: `0`. System state. Read only. What the members know together, and which `SquadBoard` that is. 0 = nobody has asked yet.
- `board`: object with up to 16 items in the order of their keys, each: number. Default: empty. System state. Read only.

## Example

With the defaults:

```json
{
  "Squad": {}
}
```
