# IkChain2D

Component of @takten/animation.

Put on the last bone of a chain: turns the chain so that the end of this bone reaches `target`, after the clips of
the step have posed it. A chain of one bone looks at its target.

## Fields

- `target`: id of an entity, or null. Default: `null`. Entity with a `Transform2D`; nothing happens while there is none.
- `bones` (Number of bones): integer from 1 to 255. Default: `2`. Bones in the chain, counted from this one upwards.
- `solver`: one of `"ccd"`, `"fabrik"`, `"twoBone"` (Two bones), `"twoBoneSequential"` (Sequential two-bone). Default: `"twoBone"`. `twoBoneSequential` aims from the weighted elbow. Only `ccd` respects bone limits.
- `flip` (Bend the other way): true or false. Default: `false`. Only has an effect if `solver` is `"twoBone"` or `"twoBoneSequential"`. Two-bone solvers: bend to the other side.
- `weight`: number from 0 to 1. Default: `1`. 0 keeps the animated pose, 1 reaches the target.
- `iterations` (Most iterations): integer from 0 to 255. Default: `16`. Only has an effect if `solver` is `"fabrik"` or `"ccd"`. Most rounds of `fabrik` and `ccd` per step.
- `order`: integer from 0 to 255. Default: `0`. Chains that others build on have a lower number, e.g. the spine before the arms.

## Example

With the defaults:

```json
{
  "IkChain2D": {}
}
```
