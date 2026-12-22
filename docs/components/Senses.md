# Senses

Component of @takten/ai.

Eyes, ears and the memory of where the target was last. Set the first part; the engine writes the rest.

## Fields

- `sightRange`: number of at least 0 in px. Default: `200`.
- `sightAngle` (Sight to each side): angle in radians of at least 0. Default: `1.0471975511965976`. Radians to each side of where the entity looks. PI sees all around.
- `lookX`: number. Default: `0`. Where it looks, as a direction in the world of any length. 0, 0 looks along the entity's x axis.
- `lookY`: number. Default: `0`.
- `targets` (Looks for): names from the project's `physics` list, separated by spaces. Default: index 1. Collider layers to look for, and those that block the view.
- `blockers` (View blocked by): names from the project's `physics` list, separated by spaces. Default: index 0.
- `hearing` (Hearing factor): number of at least 0. Default: `1`. Factor on the radius of noises; 0 is deaf.
- `hearAlongPaths` (Sound follows paths): true or false. Default: `false`. Noises travel along the paths of `Navigation` instead of through walls.
- `memory` (Steps of memory): integer of at least 0. Default: `180`. Steps until a target that is neither seen nor heard is forgotten.
- `every` (Steps between looks): integer from 1 to 65535. Default: `6`. Looks every this many steps, in turns with the others.
- `known` (Noticed something): true or false. Default: `false`. System state. Read only. There is something to remember: the fields below mean something.
- `target`: id of an entity, or null. Default: `null`. System state. Read only. Who it was; null when that is not known or it no longer exists.
- `visible` (Sees the target): true or false. Default: `false`. System state. Read only. The target was in view at the last look.
- `lastX` (Last noticed X): number in px. Default: `0`. System state. Read only. Where and in which step it was last seen or heard.
- `lastY` (Last noticed Y): number in px. Default: `0`. System state. Read only.
- `lastStep` (Last noticed in step): integer of at least 0. Default: `0`. System state. Read only.

## Example

From the preset AI agent (`ai/agent`):

```json
{
  "Transform2D": {},
  "Senses": {},
  "AiAgent": {}
}
```
