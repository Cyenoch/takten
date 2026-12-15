# Typewriter

Component of @takten/text.

Reveals `Text2D` character by character. Set `Text2D.visibleCharacters` to 0 to start from the beginning, or
`visibleRatio` with a `duration`.

## Fields

- `speed` (Characters per second): number of at least 0. Default: `30`. Characters per simulated second.
- `duration` (Total time): number of at least 0 in s. Default: `0`. Simulated seconds for the whole text, raising `Text2D.visibleRatio` instead; 0 uses `speed`. Messages need it, because their length depends on the player's language.
- `playing`: true or false. Default: `true`. Turns false by itself when everything is shown.

## Example

From the preset Typewriter (`text/typewriter`):

```json
{
  "Transform2D": {},
  "Text2D": {
    "text": "Text",
    "maxWidth": 300,
    "visibleCharacters": 0
  },
  "Typewriter": {}
}
```
