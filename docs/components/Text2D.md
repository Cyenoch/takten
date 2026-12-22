# Text2D

Component of @takten/text.

Text at the entity's transform. The entity needs `addTransform`. Lengths are in world units.

## Fields

- `text`: text. Default: `""`. Edit in the source document. Set it with `setText` or `setMessage`, or to a handle from `internText` / `pinText`.
- `message` (Text is a message key): true or false. Default: `false`. `text` is a message key, looked up in the player's language when the text is drawn, so players with different languages keep the same state. Needs `textPlugin({ messages })`.
- `params` (Message parameters): text. Default: `""`. Only has an effect if `message` is `true`. Edit in the source document. Handle of the message's parameters as JSON, or 0 for none.
- `markup` (Rich text markup): true or false. Default: `false`. The string is markup, see `parseMarkup`.
- `font`: path of a font, or "" for none. Default: `""`. Handle from `assets.asset("font", path)`; 0 is the default font.
- `size` (Font size): number of at least 0.1 in px. Default: `24`.
- `bold`: true or false. Default: `false`.
- `italic`: true or false. Default: `false`.
- `tabularNumbers` (Digits of equal width): true or false. Default: `false`. Every digit takes the same width.
- `lineHeight` (Line height factor): number of at least 0. Default: `1.25`. Multiple of `size`.
- `letterSpacing`: number in px. Default: `0`.
- `paragraphSpacing`: number of at least 0 in px. Default: `0`.
- `maxWidth`: number of at least 0 in px. Default: `0`. 0: no limit.
- `maxLines`: integer from 0 to 65535. Default: `0`. 0: no limit.
- `align` (Alignment): one of `"center"`, `"end"`, `"justify"`, `"left"`, `"right"`, `"start"`. Default: `"start"`. `TextAlignment`.
- `direction` (Text direction): one of `"auto"`, `"ltr"` (Left to right), `"rtl"` (Right to left). Default: `"auto"`. `TextDirection`.
- `wrap` (Line breaks): one of `"char"` (At any character), `"none"`, `"word"` (Keep words whole). Default: `"word"`. `TextWrap`.
- `overflow`: one of `"clip"`, `"ellipsis"`, `"ellipsis-word"` (Ellipsis after a word), `"visible"`. Default: `"visible"`. `TextOverflow`.
- `anchorX`: number. Default: `0.5`. Point of the text box that sits on the transform: 0 is left / top, 1 is right / bottom.
- `anchorY`: number. Default: `0.5`.
- `visibleCharacters` (Characters shown): number of at least -1. Default: `-1`. Characters shown, as UTF-16 units of the string without markup; negative shows everything.
- `visibleRatio` (Part shown): number from 0 to 1. Default: `1`. Part of the characters shown, 0 to 1, as well. Unlike a number of characters it does not depend on the language.
- `color`: color as "#rrggbb". Default: `"#ffffff"`. 0xRRGGBB.
- `alpha`: number from 0 to 1. Default: `1`.
- `outlineWidth`: number of at least 0 in px. Default: `0`. How far the outline reaches out of the characters; 0 for none.
- `outlineColor`: color as "#rrggbb". Default: `"#000000"`.
- `layer`: name from the project's `layer` list. Default: the one with index 0. `layers.index(name)`.
- `zIndex`: integer. Default: `0`. Higher is in front, within the layer. Ties are drawn in entity slot order.
- `visible`: true or false. Default: `true`.

### Shadows

- `shadowX` (Shadow offset X): number in px. Default: `0`.
- `shadowY` (Shadow offset Y): number in px. Default: `0`.
- `shadowColor`: color as "#rrggbb". Default: `"#000000"`.
- `shadowAlpha` (Shadow opacity): number from 0 to 1. Default: `0`. 0 for no shadow. The outline casts one too.

## Example

From the preset Label (`text/label`):

```json
{
  "Transform2D": {},
  "Text2D": {
    "text": "Text"
  }
}
```
