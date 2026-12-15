# `@takten/i18n`

Messages with typed keys and parameters, locale switching, and number and date formatting.

```ts
// messages.ts: the source language
export const en = defineMessages({
  "menu.start": "Start",
  "hud.eggs": "{count, plural, =0 {No eggs} one {# egg} other {# eggs}} in {room}",
});

// text.ts
export const Texts = defineI18n({
  source: "en",
  messages: en,
  locales: { "zh-CN": "locales/zh-CN.json", ja: "locales/ja.json" },
  assets: { "logo.png": { ja: "logo.ja.png" } },
});

const app =
  yield *
  buildApp(
    createApp()
      .use(assetsPlugin)
      .use(
        i18nPlugin(Texts, {
          files: platform,
          languages: [settings.language, ...platform.languages],
        }),
      ),
  ); // the first locale is loaded when buildApp finishes

const i18n = app.get(Texts);
i18n.t("hud.eggs", { count: 3, room: "the attic" }); // "3 eggs in the attic"
i18n.t("hud.egs"); // compile error, like a missing, extra or wrongly typed parameter
i18n.number(0.256, { percent: true }); // "26%"
i18n.date(savedAt, { date: "medium", time: "short" });
i18n.asset("logo.png"); // "logo.ja.png" in Japanese

await i18n.setLocale("ja");
```

## Where texts are shown

- **UI:** `Text(() => i18n.t("menu.start"))` from `@takten/ui` follows the language by itself. So does every binding, computed and `watch` of `@takten/signals` that reads a text, number, date, `asset()` or `locale`.
- **Texts in the World:** give the texts to `@takten/text` with `textPlugin({ messages: Texts })`. The World keeps the key, so the language never reaches the simulation.
- **Keys from data:** `i18n.message(item.nameKey, { count })` takes any string and throws if there is no such message.
- **Elsewhere:** `subscribe(listener)` is called after every switch, and `version` goes up with it.

## Messages

A subset of ICU MessageFormat, which translation tools know:

| Syntax                                                        | Parameter        |
| ------------------------------------------------------------- | ---------------- |
| `{name}`                                                      | string or number |
| `{n, number}`, `{n, number, integer}`, `{n, number, percent}` | number           |
| `{d, date}`, `{d, date, short}` (`medium`, `long`)            | Date or ms       |
| `{d, time}`, `{d, time, medium}`                              | Date or ms       |
| `{n, plural, =0 {none} one {# egg} other {# eggs}}`           | number           |
| `{who, select, she {her} other {their}}`                      | string           |

- `#` is the number of the plural, formatted. `{n}` writes a number as it is, without separators.
- Write `'{'`, `'}'` and `'#'` for the characters. Any other apostrophe is just an apostrophe (full ICU would also quote longer text).
- The source catalog is TypeScript because TypeScript reads the texts in a JSON file as plain `string`, which loses the parameters. If tools have to edit the source language as JSON, generate the module from it with `messagesModule(json, file)`.
- Other locales are JSON files with the same keys, loaded as assets of kind `messages`. A file with a malformed message, or one that uses a parameter the source message lacks, is refused as a whole, with its path and key.

## Fallback

A message that is missing or empty is looked up in the locale's `fallbacks`, or else in its language without region (`pt-BR` → `pt`), and last in the source language. It is formatted by the rules of the language it was found in.

`match()` and the `languages` option pick the best locale for the player's languages. Traditional and Simplified Chinese are kept apart, and WeChat's `zh_CN` works.

## Tools

- `reportCatalog(en, json, "ja.json")` lists missing, unknown and invalid translations.
- `messageTexts(Text.options, readText)` lists what every message can show per language, with the characters of its dates and numbers. Font subsets are made from it.
- The build plugin `{ "use": "@takten/build/messages", "config": { "i18n": "src/text.ts", "used": ["item.*"] } }` checks keys. One that a scene or prefab shows and the catalog lacks fails the build and `takten audit`, with file, entity and field. The audit also lists messages whose key no source, scene or data file has. `used` names those whose keys are put together at runtime.
- `setLocale(PSEUDO_LOCALE)` shows the source texts accented, 40% longer and in brackets: `[Šţàŕţ~~]`. Plain text on screen is not translatable, a missing bracket is cut off.

## Hosts without `Intl`

Some mini-game hosts have no `Intl` or only parts of it. Each missing part has a fixed replacement:

| Missing               | Instead                                                                                                                                                                    |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Intl.NumberFormat`   | `-1,234.5` and `25%` in every language                                                                                                                                     |
| `Intl.DateTimeFormat` | `2026-12-02 14:05` in every language                                                                                                                                       |
| `Intl.PluralRules`    | Built-in rules for zh, ja, ko, vi, th, id, ms, en, de, nl, sv, no, nb, fi, et, el, hu, tr, bg. For others pass `plurals`; a catalog with plurals and no rule does not load |

## Why not i18next

i18next 27 is already a dependency of the game in `src/`. It was considered and not wrapped:

- Its types come from one global module augmentation (`CustomTypeOptions`), so a TypeScript program can have only one catalog. All samples and tests of the engine are one program (`tsconfig.json`).
- Without `Intl.PluralRules` it logs an error and uses the English rule for every language. With the stub `Intl` that mini games install for PixiJS it does the same without the log.
- `select` and exact plural numbers need one key per combination, or a plugin.
- It is 16 KB minified and gzipped, this package 4 KB (measured with `bun build --minify`, December 2026). Detection, caching and backends would come on top, and assets already do that.
