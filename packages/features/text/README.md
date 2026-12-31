# `@takten/text`

Fonts as assets, text measurement and layout, rich text, and text in the world.

```ts
const app =
  yield *
  buildApp(
    createApp()
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(textPlugin({ platform, defaultFont: "fonts/body.ttf" }))
      .use(pixiRender())
      .use(pixiText()), // draws Text2D
  );

const sign = world.spawn();
addTransform(world, sign, { x: 100, y: 50 });
world.add(sign, Text2D, { size: 32, outlineWidth: 3, maxWidth: 240, markup: true });
setText(world, sign, "[b]Careful![/b] [color=#f80][wave]Boss ahead[/wave][/color]");

world.setField(sign, Text2D, "visibleCharacters", 0);
world.add(sign, Typewriter, { speed: 20 }); // TypewriterFinished at the end
```

## Fonts

`assets.asset("font", path)` gives the handle for `TextStyle.font` and `Text2D.font`:

| Path                                  | Font                                                                              |
| ------------------------------------- | --------------------------------------------------------------------------------- |
| `fonts/body.ttf`                      | Loaded through `platform.loadFont`. Mini games read TTF only; browsers also WOFF2 |
| `fonts/score.fnt`, `fonts/score.json` | BMFont in text, XML or JSON form; the pages next to it load as textures           |
| `systemFont("Georgia, serif")`        | Fonts of the device                                                               |

`fontPath(file, options)` adds options, and the result is still one string for scenes and markup:

```ts
fontPath("fonts/body.ttf", { bold: "fonts/body-bold.ttf", italic: "fonts/body-italic.ttf" });
fontPath("fonts/inter.ttf", { axes: { wght: 650 }, features: { smcp: 1 } });
fontPath("fonts/pixel.fnt", { filter: "nearest" });
```

- `bold`, `italic`, `boldItalic`: the files used for `weight`, `italic`, `[b]` and `[i]`. What has no file is imitated by the browser; bitmap fonts then stay regular. A variable font can be its own bold: `bold: fontPath(file, { axes: { wght: 700 } })`.
- `axes`, `features`: for font files in browsers. Mini games cannot set them, and loading fails there with that message.
- `filter`: for bitmap fonts. A BMFont file with `smooth=0` is a pixel font and uses `nearest` by itself.
- A character a font does not have comes from the default font, then from the device.
- While a font is loading, text uses the default font. `Text.version` goes up when one has loaded; whoever keeps a layout compares it and lays out again. `assets.whenLoaded()` avoids the switch.
- BMFont files with a distance field (`sdf`, `msdf`) are sharp at any size. An outline reaches as far as their range: half of `distanceRange`, at the size of the page.

## Layout

`app.get(Text).layout(text, style, maxWidth?, options?)` returns placed characters, and renderers draw exactly those.

- Lines break by the Unicode rules (UAX #14), which include the Chinese and Japanese ones for punctuation at line edges. Three things are stricter: the fullwidth tilde, ditto mark and bullet never start a line, `C++` and `100%%` stay whole, and a number stays with the Chinese, Japanese or Korean character after it, also through a sign or a space (for example, a floor number followed by its unit). Units in letters are words like any other: write `10\u00a0kg` with a no-break space. Only a piece wider than the line is split elsewhere, also a number and its unit. Thai, Lao, Khmer and Burmese break between words where the host has `Intl.Segmenter`, else between syllables, which can split a word.
- A paragraph does not end with a line of one ideograph and its punctuation: the piece before it comes down too. It stays where that piece does not fit, where the line above would have a single ideograph left, and where `maxLines` hides the last line. `wrap: "stable"` turns this off for text that is being typed, which would jump back and forth.
- Characters are grapheme clusters (UAX #29): a joined emoji, a Korean syllable or a Hindi cluster is one step for the cursor.
- Directions mix as the Unicode algorithm says (UAX #9). `align: "start"` and `"end"` follow each paragraph.
- `tabularNumbers` gives every digit the same width, with any font.
- Sizes are measured once and scaled, so a layout does not depend on the zoom or the pixel ratio.

Without `platform`, or with `glyphs: fixedGlyphs`, sizes are made up but the same everywhere: for tests, servers and the command line.

For text fields, links and tooltips. Offsets count UTF-16 units of `layout.text`:

| Function                                | Gives                                                                                             |
| --------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `positionAt(layout, x, y)`              | Where a click puts the cursor. Keep `side` with the index: some have two places                   |
| `caretAt(layout, position)`             | Where to draw the cursor                                                                          |
| `moveCaret(layout, position, motion)`   | The next position for arrow keys, Home, End and word jumps, across directions                     |
| `selectionRects(layout, start, end)`    | Areas to highlight; several per line where directions mix                                         |
| `wordAt(text, index)`                   | What a double click selects                                                                       |
| `characterBorder(text, index, forward)` | What Backspace and Delete remove: a whole emoji or Hindi cluster, or one letter of an Arabic word |
| `linkAt(layout, x, y)`, `hintAt`        | `[link]` and `[hint]` under the pointer                                                           |

### Own code and packages

Compared in December 2026 with the official test files of Unicode 16, 17 and 18. Failures are listed in that order.

| Part              | Used                       | Failures                                         | Own code before       | Others                                                                             |
| ----------------- | -------------------------- | ------------------------------------------------ | --------------------- | ---------------------------------------------------------------------------------- |
| Line breaks       | `linebreak` 2.1.0          | 13 / 9 / 0 of 16,672 to 19,346                   | 5,516 / 6,162 / 6,154 | `@cto.af/linebreak` 5.0.0: 13 / 9 / 0; `css-line-break` 2.1.0: 835 / 1,026 / 1,037 |
| Characters        | `unicode-segmenter` 0.17.3 | 1 / 0 / 10 of 766 to 1,093                       | 220 / 180 / 200       | `Intl.Segmenter` in Bun: 1 / 0 / 10; `graphemer` 1.4.0: 7 / 17 / 26                |
| Directions        | Own code, `bidi.ts`        | 0 / 0 / 0 of 91,707                              | Same                  | `bidi-js` 1.1.0: 0 / 0 / 0                                                         |
| Direction classes | Own code, `bidi.ts`        | 562 / 596 / 687 of 155,063 to 172,873 characters | 623 / 657 / 772       | `bidi-js`: 1,061 / 1,207 / 1,343                                                   |

With our stricter rules and the syllables of Thai and Khmer on top, line breaks differ from the Unicode 18 file in 41 cases, all on purpose: 38 of them are a number before a Chinese, Japanese or Korean character.

| Package or file     | Minified / gzip | Time per character: Chinese / English / Arabic / mixed |
| ------------------- | --------------- | ------------------------------------------------------ |
| `linebreak`         | 32.4 / 13.5 KB  | 68 / 64 / 62 / 58 ns                                   |
| `@cto.af/linebreak` | 24.2 / 12.8 KB  | 236 / 158 / 182 / 176 ns                               |
| `css-line-break`    | 58.6 / 9.0 KB   | 196 / 90 / 99 / 95 ns                                  |
| `unicode-segmenter` | 4.9 / 2.3 KB    | 21 / 11 / 18 / 15 ns                                   |
| `graphemer`         | 93.6 / 15.5 KB  | 151 / 130 / 152 / 164 ns                               |
| `Intl.Segmenter`    | 0               | 53 / 46 / 53 / 44 ns                                   |
| `bidi.ts`           | 7.1 / 3.5 KB    | 2 / 0 / 76 / 67 ns                                     |
| `bidi-js`           | 12.4 / 5.9 KB   | 54 / 45 / 70 / 39 ns                                   |

- **Line breaks, package.** The old rules failed a third of the cases, also in Chinese, Korean and European text. `linebreak` is as correct as `@cto.af/linebreak` and about three times as fast. `Intl.Segmenter` has no line breaks.
- **Characters, package.** The smallest and fastest, and the same on every host. `Intl.Segmenter` follows the Unicode version of the host, and older mini-game clients may not have it.
- **Directions, own code.** Equally correct, smaller, about half as many wrong classes, and almost free for text without right-to-left letters. `bidi-js` is faster on text of mixed directions. The classes that are still wrong belong to rare signs and old scripts; they matter only inside right-to-left text.
- Both packages add 37.0 KB (15.8 KB gzip) to a game. A layout of 10,000 characters takes about 3 ms, 4 ms before for Chinese and 6 ms for mixed directions.
- **WeChat and Douyin.** The mini-game bundle (ES2018) gives the right lines and characters in a bare V8 and a bare JavaScriptCore, without `Intl`, `TextDecoder`, `Buffer` and `document`. It has not run on a device or in the developer tools of either host.

Times are from Bun on a MacBook Pro (M5 Pro), with texts of 1,000 characters.

## Markup

| Tags                                                                       |                                                                                                 |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `[b]` `[i]` `[u]` `[s]` `[color=#f80]` `[bgcolor=#000]`                    | `[outline=#000 width=2]` replaces the outline of the whole text                                 |
| `[size=24]` `[font=path]` `[link=id]` `[hint="some text"]`                 | Quotes are needed around spaces                                                                 |
| `[left]` `[center]` `[right]` `[justify]` `[start]` `[end]`                | For the paragraphs that begin inside                                                            |
| `[img=path width=32 height=32]` `[br]` `[lb]` `[rb]`                       | One size is enough; the other follows the shape of a texture region                             |
| `[ul bullet=*]` `[ol type=a start=3]` `[indent]`                           | One item per line; types are `1` `a` `A` `i` `I`; they nest                                     |
| `[table=3 padding=4 bgcolor=#123 border=#456]`                             | Columns fit their text and wrap when the table is too wide                                      |
| `[cell expand=1 bgcolor=#123 border=#456]`                                 | Ends at the next `[cell]`. `expand` shares the room that is left. Anything goes in, also tables |
| `[wave amp freq spread]` `[shake amp rate]` `[tornado radius freq spread]` | Effects; all arguments are optional. They run while drawing and never touch the simulation      |
| `[rainbow freq spread]` `[pulse amp freq alpha]` `[fade start length]`     | Your own: `textPlugin({ effects })`                                                             |

Anything that is not a valid tag is shown as written. Put text from players through `escapeMarkup`.

## Strings in the World

Component fields are numbers, so `Text2D.text` holds a handle. The strings themselves are in the Arena:

- Snapshots, rollback and the state hash cover them, and a snapshot also works in another World with the same plugins.
- A handle is a hash of the content, so it does not depend on the order strings were added in.
- When the table is full, strings that no `Text2D` uses are dropped, in the same step on every machine. `setText` and `internText` fit text that changes; `pinText` keeps a string for good, for prefabs and for handles in your own components.
- They are simulation state: call them from systems and setup code, not from `app.frame` callbacks.

### Messages

Players in different languages must keep the same state. A `Text2D` can therefore hold a message key with its parameters, and the text is looked up only when it is drawn:

```ts
const Texts = defineI18n({ source: "en", messages, locales: { zh: "zh.json" } });
app.use(textPlugin({ platform, messages: Texts })).use(i18nPlugin(Texts, { files: platform }));

setMessage(world, npc, "npc.greet", { name: "Pip" });
world.add(npc, Typewriter, { duration: 1.5 });
```

- The World holds the key and the parameters (strings and numbers), never the translated text.
- A `Typewriter` on a message needs a `duration` and raises `visibleRatio`, so `TypewriterFinished` comes in the same step in every language.
- `Text.version` goes up when the language changes, so kept layouts are made again.

## Scenes

`@takten/text/authoring` registers `Text2D` and `Typewriter`. A document holds the string itself, as an asset of kind `string`, so `resolveAsset` needs the case `kind === "string" ? pinText(world, path) : …`.

## Drawing (`pixiText` in `@takten/render-pixi`)

- Characters are drawn on first use into shared 512×512 pages. The page that was not on screen for the longest time is cleared when the budget of 12 is used up.
- A text is one mesh per colour and page, merged into the sprite batches. Distance fields are turned into pictures there once per size, so they need no shader and no draw call of their own.
- Plain bitmap fonts are drawn from their pages; their outlines come from the shared ones.
- Characters are drawn at their exact size in device pixels, at any UI scale or camera zoom, and placed on whole ones. While a zoom moves, they are only drawn again in steps of half an octave.
- Nothing is uploaded while text does not change, and only the rows of a page that new characters went into when it does. At most 24 new characters are drawn per frame; the others follow in the next frames, so a dialog full of new Chinese does not stall one. After a lost WebGL context the pages are uploaded again from their canvases.
- `app.get(PixiText).warmUp(text, style, { outlineWidth })` draws the characters of a coming screen ahead, e.g. during a loading screen, and resolves when they are ready; the first frame that shows them uploads nothing. With `screens` in the fonts config of `@takten/media`, the build lists each screen's characters, and printable ASCII, `…` and `•` are always warmed up as well. Call it once for each size and outline the screen uses. Parameters that are not ASCII, such as a player's name, have to be added:

  ```ts
  import { characters } from "@project/characters";
  const pixiText = app.get(PixiText);
  await pixiText.warmUp(
    characters.shop[locale] + itemNames,
    { font: 0, size: 20 },
    { outlineWidth: 2 },
  );
  ```

- During play, visible labels get the frame's glyph budget first. Background warm-up uses the remainder. Loading another font preserves the cached glyphs of labels whose font, style and fallback chain are unaffected.
- **Paragraphs of Chinese** need more space between lines than titles: `lineHeight: 1.45` instead of the default 1.25. The editor's preset `text/paragraph` has it.
- **Scenes:** `await pixiText.warmUpScene(documents[file], zoom)` with `documents` from `@project/documents` does the same for every `Text2D` in a built scene, each with its own font, size, scale, outline and markup, and messages in the player's language. The fonts' subsets contain these characters already.
- **Characters that only exist at run time**, such as names of players or chat, are in no list. If the font file has them, they are drawn when they first appear, at most 24 per frame, so they can come a few frames late; pass known ones, like the names in a room, to `warmUp`. A subset font only has what the build found: give its rule in `@takten/media` an `input` (`"gb2312"`, or files with the characters). A character that is in no font of the project is drawn with a system font and looks different.
- **Switching the language:** warm up the new language's characters first, then call `setLocale`. Otherwise the text appears over a few frames, 24 characters at a time.
- **Damage numbers:** `pixiText.numbers(style, { outlineWidth }, "0123456789+-")` draws those characters once, onto a page that is never cleared. It returns undefined while the page of a bitmap font loads; ask again in the next frame. `font.label()` gives a label whose `set("-128")` writes its quads directly: no layout, no atlas, no upload. All labels of one font batch into one draw call; 200 changing every frame were measured at one draw call. They are for short texts in one size; a pool of them belongs to the UI.
- Other Pixi syncs use `app.get(PixiText).createNode()` and share the same pages.
