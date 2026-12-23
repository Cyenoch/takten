# Senses3D

Component of @takten/ai.

## Fields

- `sightRange`: number of at least 0 in m. Default: `20`.
- `sightAngle` (Sight to each side): angle in radians from 0 to 3.141592653589793. Default: `1.0471975511965976`. Radians to each side of where the entity looks. PI sees all around.
- `lookX`: number. Default: `0`. Where it looks, as a direction in the world of any length. 0, 0 looks along the entity's x axis.
- `lookY`: number. Default: `0`.
- `targets` (Looks for): names from the project's `physics3d` list, separated by spaces. Default: index 1. Collider layers to look for, and those that block the view.
- `blockers` (View blocked by): names from the project's `physics3d` list, separated by spaces. Default: index 0.
- `hearing` (Hearing factor): number of at least 0. Default: `1`. Factor on the radius of noises; 0 is deaf.
- `hearAlongPaths` (Sound follows paths): true or false. Default: `false`. Noises travel along the paths of `Navigation` instead of through walls.
- `memory` (Steps of memory): integer of at least 0. Default: `180`. Steps until a target that is neither seen nor heard is forgotten.
- `every` (Steps between looks): integer from 1 to 65535. Default: `6`. Looks every this many steps, in turns with the others.
- `known` (Noticed something): true or false. Default: `false`. System state. Read only. There is something to remember: the fields below mean something.
- `evidence`: one of `"noise"`, `"none"`, `"sight"`. Default: `"none"`. System state. Read only.
- `target`: id of an entity, or null. Default: `null`. System state. Read only. Who it was; null when that is not known or it no longer exists.
- `visible` (Sees the target): true or false. Default: `false`. System state. Read only. The target was in view at the last look.
- `lastX` (Last noticed X): number in m. Default: `0`. System state. Read only. Where and in which step it was last seen or heard.
- `lastY` (Last noticed Y): number in m. Default: `0`. System state. Read only.
- `lastStep` (Last noticed in step): integer of at least 0. Default: `0`. System state. Read only.
- `pending` (Sight check pending): true or false. Default: `false`. System state. Read only. Budgeted sight work and last committed sample.
- `deferred` (Deferred by): one of `"candidates"` (Candidate limit), `"capacity"` (Sight queue full), `"none"`, `"rays"` (Ray limit), `"scans"` (Scan limit). Default: `"none"`. System state. Read only.
- `candidate` (Candidates checked): integer of at least 0. Default: `0`. System state. Read only.
- `lastCandidate` (Last candidate checked): id of an entity, or null. Default: `null`. System state. Read only.
- `sampled` (Last sample step): integer of at least 0. Default: `0`. System state. Read only.
- `blocker` (View blocked by entity): id of an entity, or null. Default: `null`. System state. Read only.
- `lookZ`: number. Default: `0`.
- `verticalAngle` (Vertical half angle): angle in radians from 0 to 3.141592653589793. Default: `0.7853981633974483`.
- `lastZ` (Last noticed Z): number in m. Default: `0`. System state. Read only.
- `footOffset`: number in m. Default: `0`. Vertical offset from body origin to walkable surface for path hearing.

## Example

With the defaults:

```json
{
  "Senses3D": {}
}
```
