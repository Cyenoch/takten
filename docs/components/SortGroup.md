# SortGroup

Component of @takten/render.

Makes an entity and everything below it (`ChildOf`) one picture: nothing else is ever drawn between its parts, and
in a layer with `sort: "y"` all of it stands where this entity does. Inside, parts are drawn by their own `zIndex`.
A group inside another group has no effect.

## Fields

- `zIndex`: integer. Default: `0`. That of the whole group.
- `alpha`: number from 0 to 1. Default: `1`. Fades the group as one picture, so that its parts do not show through each other. Between 0 and 1 the group costs a render pass of its own in every view.

## Example

With the defaults:

```json
{
  "SortGroup": {}
}
```
