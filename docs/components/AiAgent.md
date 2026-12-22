# AiAgent

Component of @takten/ai.

An entity that thinks. Set `tree`, at the latest when the entity is created.

## Fields

- `tree` (Behaviour tree): path of a behaviorTree, or "" for none. Default: `""`. Edit in the source document. Handle from `Brain.tree` or `Ai.file`. Changing it stops the old tree and starts the new one.
- `every` (Steps between decisions): integer from 1 to 65535. Default: `6`. Thinks every this many steps. Agents take turns, so that the work is spread over the steps.
- `wake`: true or false. Default: `false`. System state. Read only. Think in the next step in any case, see `wake`.
- `running`: path of a behaviorTree, or "" for none. Default: `""`. System state. Read only. Everything from here on is written by the engine. The tree the fields below belong to.
- `cells`: object with up to 32 items in the order of their keys, each: integer of at least 0. Default: empty. System state. Read only. See `cell` in `compile.ts`.
- `board`: object with up to 16 items in the order of their keys, each: number. Default: empty. System state. Read only.
- `results`: object with up to 4 items in the order of their keys, each: integer of at least 0. Default: empty. System state. Read only. Last result of every node, two bits each, for `explain`.

## Example

From the preset AI agent (`ai/agent`):

```json
{
  "Transform2D": {},
  "Senses": {},
  "AiAgent": {}
}
```
