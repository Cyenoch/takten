# SquadMember

Component of @takten/ai.

Set `squad`; the engine writes the rest. What a member holds is here, so nothing is left over when it dies.

## Fields

- `squad`: id of an entity, or null. Default: `null`.
- `turn`: integer from 0 to 255. Default: `0`. Only systems write it. Index in `TURNS` + 1 of the turn it has, and the step in which that is over. 0 = none.
- `turnEnd`: integer of at least 0. Default: `0`. Only systems write it.
- `asks`: integer from 0 to 255. Default: `0`. Only systems write it. The same for the turn it asks for, since when, and the last step in which that counts.
- `askedAt`: integer of at least 0. Default: `0`. Only systems write it.
- `askEnd`: integer of at least 0. Default: `0`. Only systems write it.
- `priority`: number. Default: `0`. Only systems write it.
- `around` (Surrounds): id of an entity, or null. Default: `null`. Only systems write it. Whom it surrounds, and its place relative to that.
- `placeX`: number. Default: `0`. Only systems write it.
- `placeY`: number. Default: `0`. Only systems write it.

## Example

With the defaults:

```json
{
  "SquadMember": {}
}
```
