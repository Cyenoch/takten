import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { Platform } from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";
import { Text as Label, UiApi, uiPlugin, type UiTextNode } from "@takten/ui";
import { Effect, Layer } from "effect";

import {
  compileCatalog,
  messageTextsFromEffective,
  reportCatalog,
  resolveEffectiveLocales,
} from "./compiler";
import {
  I18nSourceOverride,
  PSEUDO_LOCALE,
  defineI18n,
  i18nLayer,
  i18nPlugin,
  matchLocale,
  type CompactCatalog,
  type I18n,
  type I18nPluginOptions,
  type MessageKeyFor,
} from "./index";

interface SampleParamsMap {
  readonly "menu.start": never;
  readonly "hud.eggs": { readonly count: number; readonly room: string | number };
  readonly "boss.taunt": { readonly who: string; readonly n: number };
  readonly "result.rate": { readonly rate: number; readonly day: Date | number };
  readonly "help.braces": never;
}

const RAW_EN = {
  "menu.start": "Start",
  "hud.eggs": "{count, plural, =0 {No eggs} one {# egg} other {# eggs}} in {room}",
  "boss.taunt":
    "{who, select, she {Her} he {His} other {Their}} {n, plural, one {egg} other {eggs}}!",
  "result.rate": "{rate, number, percent} on {day, date, short}",
  "help.braces": "Type '{'name'}' - it's easy",
} as const;

const FILES: Record<string, CompactCatalog> = {
  "@locale/pl.json": compileCatalog(
    {
      "menu.start": "Graj",
      "hud.eggs":
        "{count, plural, one {# jajko} few {# jajka} many {# jajek} other {# jajka}} w {room}",
    },
    { stripEmpty: true },
  ),
  "@locale/pt.json": compileCatalog(
    { "menu.start": "Iniciar", "boss.taunt": "" },
    { stripEmpty: true },
  ),
  "@locale/pt-BR.json": compileCatalog({ "help.braces": "Digite" }, { stripEmpty: true }),
  "@locale/zh-TW.json": compileCatalog({ "menu.start": "開始" }, { stripEmpty: true }),
  "@locale/bad.json": { "menu.start": ["Start ", [1, "hero"]] },
};

const Text = defineI18n<SampleParamsMap>()({
  source: "en",
  catalog: compileCatalog(RAW_EN),
  locales: {
    pl: "@locale/pl.json",
    pt: "@locale/pt.json",
    "pt-BR": "@locale/pt-BR.json",
    "zh-TW": "@locale/zh-TW.json",
    bad: "@locale/bad.json",
  },
  fallbacks: { "zh-TW": ["pl"] },
  assets: { "logo.png": { pt: "logo.pt.png" } },
});

function setup(options: I18nPluginOptions = {}) {
  const files = { fetchText: (path: string) => Effect.succeed(JSON.stringify(FILES[path])) };
  const app = buildTestApp(
    createApp()
      .use(assetsPlugin)
      .use(i18nPlugin(Text, { files, ...options })),
  );
  return { app, i18n: app.get(Text) };
}

/** Runs `fn` on a host with the given `Intl`, e.g. `{}` for the stub mini games use to satisfy PixiJS. */
async function withIntl(value: unknown, fn: () => Promise<void>): Promise<void> {
  const original = Object.getOwnPropertyDescriptor(globalThis, "Intl") as PropertyDescriptor;
  Object.defineProperty(globalThis, "Intl", { ...original, value });
  try {
    await fn();
  } finally {
    Object.defineProperty(globalThis, "Intl", original);
  }
}

describe("messages", () => {
  test("plurals, exact numbers, select and quoted braces", () => {
    const { t } = setup().i18n;
    const eggs = (count: number) => t("hud.eggs", { count, room: "the attic" });
    expect([0, 1, 2, 1500].map(eggs)).toEqual([
      "No eggs in the attic",
      "1 egg in the attic",
      "2 eggs in the attic",
      "1,500 eggs in the attic",
    ]);
    expect(t("boss.taunt", { who: "she", n: 1 })).toBe("Her egg!");
    expect(t("boss.taunt", { who: "it", n: 2 })).toBe("Their eggs!");
    expect(t("help.braces")).toBe("Type {name} - it's easy");
  });

  test("a malformed source message is reported with its key during compilation", () => {
    expect(() => compileCatalog({ "a.b": "{n, plural, one {# egg}}" }, { locale: "en" })).toThrow(
      /message "a\.b" \(en\): \{n, plural\} needs a branch "other"/,
    );
  });
});

describe("locales", () => {
  test("switching uses the new language's plural rules and tells subscribers once it is in effect", async () => {
    const { i18n } = setup();
    const heard: string[] = [];
    const stop = i18n.subscribe(() => heard.push(`${i18n.locale} ${i18n.t("menu.start")}`));
    await i18n.setLocale("pl");
    expect([1, 3, 5].map((count) => i18n.t("hud.eggs", { count, room: "x" }))).toEqual([
      "1 jajko w x",
      "3 jajka w x",
      "5 jajek w x",
    ]);
    stop();
    await i18n.setLocale("en");
    expect(heard).toEqual(["pl Graj"]);
  });

  test("a missing or empty message falls back along the chain, with the plurals of the language it is in", async () => {
    const { i18n } = setup();
    await i18n.setLocale("pt-BR");
    expect(i18n.t("help.braces")).toBe("Digite");
    expect(i18n.t("menu.start")).toBe("Iniciar");
    expect(i18n.t("boss.taunt", { who: "he", n: 1 })).toBe("His egg!");
    expect(i18n.asset("logo.png")).toBe("logo.pt.png");
    expect(i18n.asset("other.png")).toBe("other.png");
    await i18n.setLocale("zh-TW");
    expect(i18n.t("menu.start")).toBe("開始");
    // Chinese has a single plural form; the Polish message still needs its own.
    expect(i18n.t("hud.eggs", { count: 3, room: "x" })).toBe("3 jajka w x");
  });

  test("a locale that cannot be loaded leaves the current one, and can be tried again", async () => {
    let online = false;
    const fetchText = (path: string) =>
      Effect.suspend(() =>
        online ? Effect.succeed(JSON.stringify(FILES[path])) : Effect.fail(new Error("offline")),
      );
    const { app, i18n } = setup({ files: { fetchText } });
    await expect(i18n.setLocale("pl")).rejects.toThrow(/cannot load "pl": offline/);
    expect(i18n.t("menu.start")).toBe("Start");
    online = true;
    await i18n.setLocale("pl");
    expect(i18n.t("menu.start")).toBe("Graj");
    // Loading screens wait for this one.
    await runTest(app.get(Assets).whenLoaded());
    await expect(i18n.setLocale("bad")).rejects.toThrow(
      /"@locale\/bad.json" menu\.start: .*no parameter "hero"/,
    );
    expect(i18n.locale).toBe("pl");
  });

  test("of two overlapping switches the later one wins, whichever file arrives first", async () => {
    const arrive = new Map<string, () => void>();
    const { i18n } = setup({
      files: {
        fetchText: (path) =>
          Effect.promise(
            () =>
              new Promise((resolve) =>
                arrive.set(path, () => resolve(JSON.stringify(FILES[path]))),
              ),
          ),
      },
    });
    const first = i18n.setLocale("pl");
    const second = i18n.setLocale("pt");
    arrive.get("@locale/pt.json")?.();
    await second;
    arrive.get("@locale/pl.json")?.();
    await first;
    expect(i18n.locale).toBe("pt");
  });

  test("the app starts in the best match for the player's languages", async () => {
    await runTest(
      Effect.gen(function* () {
        const files = { fetchText: (path: string) => Effect.succeed(JSON.stringify(FILES[path])) };
        const app = yield* buildApp(
          createApp()
            .use(assetsPlugin)
            .use(i18nPlugin(Text, { files, languages: ["fr", "pt_BR"] })),
        );
        const i18n = app.get(Text);
        expect(i18n.locale).toBe("pt-BR");
        yield* app.get(Assets).whenLoaded();
        expect(i18n.match(["fr"])).toBe("en");
        expect(matchLocale(["zh-HK"], ["zh-CN", "zh-TW"])).toBe("zh-TW");
        expect(matchLocale(["zh_SG"], ["zh-TW", "zh-CN"])).toBe("zh-CN");
      }),
    );
  });

  test("the pseudo-locale is longer and accented and keeps the parameters", async () => {
    const { i18n } = setup();
    await i18n.setLocale(PSEUDO_LOCALE);
    expect(i18n.t("menu.start")).toBe("[Šţàŕţ~~]");
    expect(i18n.t("hud.eggs", { count: 2, room: "attic" })).toBe("[2 éĝĝš~~ îñ ~attic]");
  });
});

describe("a host without Intl", () => {
  for (const [name, value] of [
    ["no", undefined],
    ["an empty", {}],
  ] as const) {
    test(`with ${name} Intl object: plain formats and built-in plural rules`, () =>
      withIntl(value, async () => {
        const { i18n } = setup();
        expect(i18n.t("hud.eggs", { count: 1, room: "x" })).toBe("1 egg in x");
        expect(i18n.number(-1234.5)).toBe("-1,234.5");
        expect(i18n.number(0.256, { percent: true, minDecimals: 1 })).toBe("25.6%");
        const at = Date.UTC(2026, 11, 2, 9, 5);
        expect(i18n.date(at, { utc: true })).toBe("2026-12-02");
        expect(i18n.date(at, { time: "short", utc: true })).toBe("09:05");
      }));
  }

  test("a language without a built-in rule is refused when switching, unless the game has one", () =>
    withIntl(undefined, async () => {
      const { i18n } = setup();
      await expect(i18n.setLocale("pl")).rejects.toThrow(/no built-in plural rule for "pl"/);
      expect(i18n.locale).toBe("en");

      const own = defineI18n<{ readonly eggs: { readonly n: number } }>()({
        source: "pl",
        catalog: compileCatalog({ eggs: "{n, plural, one {jajko} few {jajka} other {jajek}}" }),
        locales: {},
        plurals: { pl: (n) => (n === 1 ? "one" : n < 5 ? "few" : "many") },
      });
      const { t } = buildTestApp(createApp().use(assetsPlugin).use(i18nPlugin(own))).get(own);
      expect([1, 3, 5].map((n) => t("eggs", { n }))).toEqual(["jajko", "jajka", "jajek"]);
    }));
});

test("the report for tools lists missing, unknown and invalid translations", () => {
  const json = JSON.stringify({
    "menu.start": "",
    "menu.old": "Alt",
    "hud.eggs": "{count, plural, other {# Eier}} in {place}",
    "help.braces": "Einfach",
  });
  const report = reportCatalog(RAW_EN, json, "de.json");
  expect(report.missing).toEqual(["menu.start", "boss.taunt", "result.rate"]);
  expect(report.unknown).toEqual(["menu.old"]);
  expect(report.invalid.map((i) => i.key)).toEqual(["hud.eggs"]);
  expect(report.invalid[0]?.problem).toMatch(/no parameter "place"/);
});

describe("the texts listed for tools", () => {
  test("have every branch of a message, and leave out what is not translated", () => {
    const effective = resolveEffectiveLocales({
      source: "en",
      baseSource: RAW_EN,
      locales: {
        pl: {
          "menu.start": "Graj",
          "hud.eggs":
            "{count, plural, one {# jajko} few {# jajka} many {# jajek} other {# jajka}} w {room}",
        },
      },
    });
    const texts = messageTextsFromEffective(effective, { localeFiles: { pl: "pl.messages" } });
    const find = (locale: string, key: string) =>
      texts.find((text) => text.locale === locale && text.key === key);
    for (const word of ["Her", "His", "Their", "egg", "eggs"]) {
      expect(find("en", "boss.taunt")?.text).toContain(word);
    }
    expect(find("pl", "hud.eggs")?.file).toBe("pl.messages");
    for (const word of ["jajko", "jajka", "jajek"]) {
      expect(find("pl", "hud.eggs")?.text).toContain(word);
    }
    expect(find("pl", "boss.taunt")).toBeUndefined();
  });

  // Names for parts of the day, other digits, and a word between date and time.
  for (const locale of ["zh-TW", "ar-EG", "fr"]) {
    test(`have every character of the times of a day in ${locale}`, () => {
      const raw = { time: "{at, time}" };
      const effective = resolveEffectiveLocales({ source: locale, baseSource: raw, locales: {} });
      const texts = messageTextsFromEffective(effective);
      const listed = (key?: string) => texts.find((text) => text.key === key)?.text ?? "";
      const def = defineI18n<{ readonly time: { readonly at: Date | number } }>()({
        source: locale,
        catalog: compileCatalog(raw),
        locales: {},
      });
      const i18n = buildTestApp(createApp().use(assetsPlugin).use(i18nPlugin(def))).get(def);
      const lacking = new Set<string>();
      for (let minute = 0; minute < 24 * 60; minute += 7) {
        const at = Date.UTC(2026, 11, 2, 0, minute);
        for (const c of i18n.t("time", { at })) if (!listed("time").includes(c)) lacking.add(c);
        const both = i18n.date(at, { date: "long", time: "short" });
        for (const c of both) if (!listed().includes(c)) lacking.add(c);
      }
      expect([...lacking]).toEqual([]);
    });
  }
});

/** Only checked by tsc. */
void (() => {
  const { t, setLocale } = setup().i18n;
  t("result.rate", { rate: 0.5, day: new Date() });
  // @ts-expect-error Misspelt key.
  t("menu.strat");
  // @ts-expect-error Missing parameters.
  t("hud.eggs");
  // @ts-expect-error `room` is missing.
  t("hud.eggs", { count: 1 });
  // @ts-expect-error A plural needs a number.
  t("hud.eggs", { count: "1", room: "x" });
  // @ts-expect-error A parameter the message does not have.
  t("hud.eggs", { count: 1, room: "x", hero: "y" });
  // @ts-expect-error A select needs a string; `n` is found behind its branches.
  t("boss.taunt", { who: 1, n: 1 });
  // @ts-expect-error `n` is missing.
  t("boss.taunt", { who: "she" });
  // @ts-expect-error A message without parameters takes none; quoted braces are text.
  t("help.braces", { name: "x" });
  // @ts-expect-error Unknown locale.
  void setLocale("xx");
});

test("texts in the UI follow the language by themselves", async () => {
  const platform = headlessForTests({ viewport: { width: 800, height: 600 } });
  const files = { fetchText: (path: string) => Effect.succeed(JSON.stringify(FILES[path])) };
  const app = buildTestApp(
    createApp()
      .use(assetsPlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform }))
      .use(i18nPlugin(Text, { files })),
  );
  const i18n = app.get(Text);
  const nodes: UiTextNode[] = [];
  let reads = 0;
  app.get(UiApi).mount(() => {
    nodes.push(
      Label(() => {
        reads++;
        return i18n.t("menu.start");
      }),
      Label(() => i18n.number(1234.5)),
      Label(() => i18n.asset("logo.png")),
      Label(() => i18n.locale),
    );
    return nodes;
  });
  const shown = () => {
    platform.clock.advance(17);
    app.frame(0.017);
    return nodes.map((node) => node.text.value);
  };
  expect(shown()).toEqual(["Start", "1,234.5", "logo.png", "en"]);
  await i18n.setLocale("pt");
  expect(shown()).toEqual(["Iniciar", "1.234,5", "logo.pt.png", "pt"]);
  shown();
  expect(reads).toBe(2);
});

test("messages whose key comes from data: same texts, checked when used, with a version for caches", async () => {
  const { i18n } = setup();
  const params = { count: 2, room: "x" };
  expect(i18n.message("hud.eggs", params)).toBe(i18n.t("hud.eggs", params));
  expect(() => i18n.message("hud.egs")).toThrow(/there is no message "hud.egs"/);
  const { version } = i18n;
  await i18n.setLocale("pl");
  expect(i18n.version).toBeGreaterThan(version);
  expect(i18n.message("menu.start")).toBe("Graj");
});

interface CompactParamsMap {
  readonly "menu.start": never;
  readonly "help.braces": never;
  readonly "hud.eggs": { readonly count: number };
  readonly "who.title": { readonly role: string };
  readonly "both.params": { readonly count: number; readonly role: string };
}

const COMPACT_SOURCE: CompactCatalog = compileCatalog({
  "menu.start": "Start",
  "help.braces": "Type '{'name'}' - it's easy",
  "hud.eggs": "{count, plural, =0 {No eggs} one {# egg} other {# eggs}}",
  "who.title": "{role, select, boss {Boss} other {Guard}}",
  "both.params": "{role, select, boss {Boss} other {Mob}}: {count, number}",
});

const COMPACT_LOCALES: Record<string, CompactCatalog> = {
  "@locale/pl.json": compileCatalog({
    "menu.start": "Graj",
    "hud.eggs": "{count, plural, one {# jajko} few {# jajka} many {# jajek} other {# jajka}}",
  }),
  "@locale/zh-TW.json": compileCatalog({
    "menu.start": "開始",
  }),
};

const CompactText = defineI18n<CompactParamsMap>()({
  source: "en",
  catalog: COMPACT_SOURCE,
  locales: {
    pl: "@locale/pl.json",
    "zh-TW": "@locale/zh-TW.json",
  },
  subpackages: {
    pl: "i18n-pl",
    "zh-TW": "i18n-zh-TW",
  },
  fallbacks: {
    "zh-TW": ["pl"],
  },
});

describe("compact runtime, subpackages & per-App snapshots", () => {
  test("renders precompiled CompactCatalog with escaped literals and PSEUDO_LOCALE (zero ICU parser)", async () => {
    const files = {
      loadSubpackage: () => Effect.void,
      fetchText: (path: string) => Effect.succeed(JSON.stringify(COMPACT_LOCALES[path])),
    };
    const app = buildTestApp(createApp().use(assetsPlugin).use(i18nPlugin(CompactText, { files })));
    const i18n = app.get(CompactText);
    expect(i18n.t("help.braces")).toBe("Type {name} - it's easy");
    expect(i18n.t("hud.eggs", { count: 0 })).toBe("No eggs");
    expect(i18n.t("hud.eggs", { count: 2 })).toBe("2 eggs");
    expect(i18n.t("who.title", { role: "boss" })).toBe("Boss");

    await i18n.setLocale(PSEUDO_LOCALE);
    expect(i18n.t("menu.start")).toBe("[Šţàŕţ~~]");
    expect(i18n.t("hud.eggs", { count: 2 })).toBe("[2 éĝĝš~~]");

    await i18n.setLocale("pl");
    expect(i18n.t("menu.start")).toBe("Graj");
    expect(i18n.t("hud.eggs", { count: 3 })).toBe("3 jajka");
  });

  test("rejects malformed compact locale JSON, unknown/incompatible params, and invalid number styles before caching", async () => {
    let payload: unknown = { "hud.eggs": [[4, "count", [["one", ["x"]]]]] };
    const files = {
      loadSubpackage: () => Effect.void,
      fetchText: () => Effect.succeed(JSON.stringify(payload)),
    };
    const app = buildTestApp(createApp().use(assetsPlugin).use(i18nPlugin(CompactText, { files })));
    const i18n = app.get(CompactText);
    await expect(i18n.setLocale("pl")).rejects.toThrow(/missing required "other" branch/);
    expect(i18n.locale).toBe("en");

    // Injecting a placeholder into a zero-param source key must fail before caching.
    payload = { "menu.start": ["Graj ", [1, "hero"]] };
    await expect(i18n.setLocale("pl")).rejects.toThrow(/no parameter "hero"/);
    expect(i18n.locale).toBe("en");

    // Incompatible parameter kind (number used as date) must fail before caching.
    payload = { "hud.eggs": [[3, "count", { date: "short" }]] };
    await expect(i18n.setLocale("pl")).rejects.toThrow(/is number in the source message/);
    expect(i18n.locale).toBe("en");

    // Invalid NumberStyle range (minDecimals > maxDecimals) must fail before caching.
    payload = { "hud.eggs": [[2, "count", { minDecimals: 3, maxDecimals: 1 }]] };
    await expect(i18n.setLocale("pl")).rejects.toThrow(
      /minDecimals \(3\) cannot exceed maxDecimals/,
    );
    expect(i18n.locale).toBe("en");

    // Because invalid payloads were never cached, retrying with valid JSON succeeds.
    payload = COMPACT_LOCALES["@locale/pl.json"];
    await i18n.setLocale("pl");
    expect(i18n.locale).toBe("pl");
    expect(i18n.t("menu.start")).toBe("Graj");
  });

  test("refuses to fetch a subpackaged locale when platform lacks loadSubpackage (unless in-memory snapshot is provided)", async () => {
    let fetched = false;
    const filesWithoutSubpkg = {
      fetchText: (path: string) => {
        fetched = true;
        return Effect.succeed(JSON.stringify(COMPACT_LOCALES[path]));
      },
    };
    const app = buildTestApp(
      createApp()
        .use(assetsPlugin)
        .use(i18nPlugin(CompactText, { files: filesWithoutSubpkg })),
    );
    const i18n = app.get(CompactText);
    await expect(i18n.setLocale("pl")).rejects.toThrow(/does not provide loadSubpackage/);
    expect(fetched).toBe(false);
    expect(i18n.locale).toBe("en");

    // With an explicit in-memory localeCatalogs snapshot, no subpackage or file fetch is needed.
    const frozenApp = buildTestApp(
      createApp()
        .use(assetsPlugin)
        .use(
          i18nPlugin(CompactText, {
            files: filesWithoutSubpkg,
            localeCatalogs: { pl: COMPACT_LOCALES["@locale/pl.json"]! },
          }),
        ),
    );
    await frozenApp.get(CompactText).setLocale("pl");
    expect(frozenApp.get(CompactText).t("menu.start")).toBe("Graj");
    expect(fetched).toBe(false);
  });

  test("replaceCatalog during in-flight setLocale is not overwritten, and locales sharing a file keep independent caches", async () => {
    let resolveFetch: ((text: string) => void) | undefined;
    const files = {
      loadSubpackage: () => Effect.void,
      fetchText: () =>
        Effect.promise<string>(
          () =>
            new Promise((resolve) => {
              resolveFetch = resolve;
            }),
        ),
    };
    const app = buildTestApp(createApp().use(assetsPlugin).use(i18nPlugin(CompactText, { files })));
    const i18n = app.get(CompactText);
    const switching = i18n.setLocale("pl");
    // Update live preview while fetch is still in flight.
    i18n.replaceCatalog("pl", compileCatalog({ "menu.start": "Podgląd na żywo" }));
    i18n.replaceCatalog("en", { ...COMPACT_SOURCE, "help.braces": "Live Source Fallback" });
    resolveFetch?.(JSON.stringify(COMPACT_LOCALES["@locale/pl.json"]));
    await switching;
    expect(i18n.locale).toBe("pl");
    expect(i18n.t("menu.start")).toBe("Podgląd na żywo");
    expect(i18n.t("help.braces")).toBe("Live Source Fallback");

    // Two locales sharing the same file path keep distinct subpackages, plural rules, and Assets state.
    const subpkgCalls: string[] = [];
    const SharedDef = defineI18n<{ readonly eggs: { readonly count: number } }>()({
      source: "en",
      catalog: compileCatalog({ eggs: "{count, plural, one {# egg} other {# eggs}}" }),
      locales: {
        "zh-HK": "@locale/shared.json",
        "zh-TW": "@locale/shared.json",
      },
      subpackages: {
        "zh-HK": "pkg-hk",
        "zh-TW": "pkg-tw",
      },
      plurals: {
        "zh-HK": (n) => (n === 2 ? "one" : "other"),
        "zh-TW": (n) => (n === 5 ? "one" : "other"),
      },
    });
    const sharedPayload = JSON.stringify(
      compileCatalog({ eggs: "{count, plural, one {SPECIAL #} other {NORMAL #}}" }),
    );
    let failSecondLocale = false;
    const sharedApp = buildTestApp(
      createApp()
        .use(assetsPlugin)
        .use(
          i18nPlugin(SharedDef, {
            files: {
              loadSubpackage: (name) =>
                Effect.sync(() => {
                  subpkgCalls.push(name);
                }),
              fetchText: () =>
                Effect.suspend(() =>
                  failSecondLocale
                    ? Effect.fail(new Error("shared-file transient failure"))
                    : Effect.succeed(sharedPayload),
                ),
            },
          }),
        ),
    );
    const sharedI18n = sharedApp.get(SharedDef);
    const sharedAssets = sharedApp.get(Assets);
    await sharedI18n.setLocale("zh-HK");
    expect(sharedI18n.t("eggs", { count: 2 })).toBe("SPECIAL 2");
    expect(sharedI18n.t("eggs", { count: 5 })).toBe("NORMAL 5");
    await runTest(sharedAssets.whenLoaded());

    // Second locale sharing the same file fails: Assets must NOT mask zh-TW's failure behind zh-HK's loaded state.
    failSecondLocale = true;
    await expect(sharedI18n.setLocale("zh-TW")).rejects.toThrow(/shared-file transient failure/);
    expect(sharedI18n.locale).toBe("zh-HK");
    await expect(runTest(sharedAssets.whenLoaded())).rejects.toThrow(/zh-TW/);

    // Retrying zh-TW once online recovers both i18n and Assets independently.
    failSecondLocale = false;
    await sharedI18n.setLocale("zh-TW");
    expect(sharedI18n.t("eggs", { count: 2 })).toBe("NORMAL 2");
    expect(sharedI18n.t("eggs", { count: 5 })).toBe("SPECIAL 5");
    await runTest(sharedAssets.whenLoaded());
    expect(subpkgCalls).toEqual(["pkg-hk", "pkg-tw"]);
  });

  test("validates parameter contract and format bounds in sourceCatalog, localeCatalogs, and replaceCatalog", async () => {
    // 1. localeCatalogs rejects unknown param on zero-param key and invalid NumberStyle range.
    expect(() =>
      buildTestApp(
        createApp()
          .use(assetsPlugin)
          .use(
            i18nPlugin(CompactText, {
              localeCatalogs: { pl: { "menu.start": ["Graj ", [1, "hero"]] } },
            }),
          ),
      ),
    ).toThrow(/no parameter "hero"/);
    expect(() =>
      buildTestApp(
        createApp()
          .use(assetsPlugin)
          .use(
            i18nPlugin(CompactText, {
              localeCatalogs: {
                pl: { "hud.eggs": [[2, "count", { minDecimals: 3, maxDecimals: 1 }]] },
              },
            }),
          ),
      ),
    ).toThrow(/minDecimals \(3\) cannot exceed maxDecimals/);

    // 2. sourceCatalog override rejects breaking the defined public parameter contract.
    expect(() =>
      buildTestApp(
        createApp()
          .use(assetsPlugin)
          .use(
            i18nPlugin(CompactText, {
              sourceCatalog: { ...COMPACT_SOURCE, "menu.start": ["Start ", [1, "hero"]] },
            }),
          ),
      ),
    ).toThrow(/changes parameter contract/);

    // 3. replaceCatalog (both target locale and source locale) rejects contract violations and preserves previous state.
    const app = buildTestApp(
      createApp()
        .use(assetsPlugin)
        .use(
          i18nPlugin(CompactText, {
            localeCatalogs: { pl: COMPACT_LOCALES["@locale/pl.json"]! },
          }),
        ),
    );
    const i18n = app.get(CompactText);
    await i18n.setLocale("pl");
    const versionBefore = i18n.version;

    expect(() => i18n.replaceCatalog("pl", { "menu.start": ["Bad ", [1, "hero"]] })).toThrow(
      /no parameter "hero"/,
    );
    expect(() =>
      i18n.replaceCatalog("pl", { "hud.eggs": [[3, "count", { date: "short" }]] }),
    ).toThrow(/is number in the source message/);
    expect(() =>
      i18n.replaceCatalog("en", { ...COMPACT_SOURCE, "menu.start": ["Bad ", [1, "hero"]] }),
    ).toThrow(/changes parameter contract/);
    expect(() => i18n.replaceCatalog("en", { ...COMPACT_SOURCE, "hud.eggs": "no param" })).toThrow(
      /changes parameter contract/,
    );
    expect(() => i18n.replaceCatalog("en", { "menu.start": "Missing others" })).toThrow(
      /missing defined source key/,
    );
    expect(() => i18n.replaceCatalog("en", { ...COMPACT_SOURCE, extra: "Added" })).toThrow(
      /unknown key "extra"/,
    );

    // State and version remained completely untouched across every rejected replaceCatalog call.
    expect(i18n.version).toBe(versionBefore);
    expect(i18n.t("menu.start")).toBe("Graj");
    expect(i18n.t("help.braces")).toBe("Type {name} - it's easy");
  });

  test("calls platform.loadSubpackage before fetchText on startup auto-match and runtime switch (including fallbackChain)", async () => {
    const loadedSubpackages = new Set<string>();
    const events: string[] = [];
    const subpkgForPath: Record<string, string> = {
      "@locale/pl.json": "i18n-pl",
      "@locale/zh-TW.json": "i18n-zh-TW",
    };

    const gatedFiles = {
      loadSubpackage: (name: string) =>
        Effect.sync(() => {
          events.push(`subpkg:${name}`);
          loadedSubpackages.add(name);
        }),
      fetchText: (path: string) =>
        Effect.suspend(() => {
          const needed = subpkgForPath[path];
          if (needed && !loadedSubpackages.has(needed)) {
            return Effect.fail(new Error(`await platform.loadSubpackage("${needed}") first`));
          }
          events.push(`fetch:${path}`);
          return Effect.succeed(JSON.stringify(COMPACT_LOCALES[path]));
        }),
    };

    // 1. Startup auto-match ("zh-TW" has fallbackChain ["zh-TW", "pl"]) must load both subpackages first.
    await runTest(
      Effect.gen(function* () {
        const app = yield* buildApp(
          createApp()
            .use(assetsPlugin)
            .use(i18nPlugin(CompactText, { files: gatedFiles, languages: ["zh-TW"] })),
        );
        const i18n = app.get(CompactText);
        expect(i18n.locale).toBe("zh-TW");
        expect(i18n.t("menu.start")).toBe("開始");
        expect(i18n.t("hud.eggs", { count: 5 })).toBe("5 jajek");
        expect(events.indexOf("subpkg:i18n-zh-TW")).toBeLessThan(
          events.indexOf("fetch:@locale/zh-TW.json"),
        );
        expect(events.indexOf("subpkg:i18n-pl")).toBeLessThan(
          events.indexOf("fetch:@locale/pl.json"),
        );
      }),
    );

    // 2. Runtime setLocale using ambient Platform layer + retry after transient subpackage failure.
    let subpkgOnline = false;
    const runtimeLoaded = new Set<string>();
    const subpkgCalls: string[] = [];
    const basePlatform = headlessForTests({ viewport: { width: 800, height: 600 } });
    const mockPlatform = {
      ...basePlatform,
      loadSubpackage: (name: string) =>
        Effect.suspend(() => {
          subpkgCalls.push(name);
          if (!subpkgOnline) return Effect.fail(new Error("subpkg offline"));
          runtimeLoaded.add(name);
          return Effect.void;
        }),
      fetchText: (path: string) =>
        Effect.suspend(() => {
          const needed = subpkgForPath[path];
          if (needed && !runtimeLoaded.has(needed)) {
            return Effect.fail(new Error(`await platform.loadSubpackage("${needed}") first`));
          }
          return Effect.succeed(JSON.stringify(COMPACT_LOCALES[path]));
        }),
    };

    await runTest(
      Effect.gen(function* () {
        const app = yield* buildApp(
          createApp()
            .use(assetsPlugin)
            .use({
              name: "custom-i18n",
              requires: ["assets"],
              build(b) {
                b.provide(CompactText, {
                  backend: "builtin",
                  capabilities: { deterministic: false, rollback: false, presentationOnly: true },
                  layer: i18nLayer(CompactText),
                });
              },
            }),
        ).pipe(Effect.provide(Layer.succeed(Platform, mockPlatform as never)));

        const i18n = app.get(CompactText);
        yield* Effect.promise(async () => {
          await expect(i18n.setLocale("pl")).rejects.toThrow(/subpkg offline/);
        });
        expect(i18n.locale).toBe("en");

        subpkgOnline = true;
        yield* Effect.promise(() => i18n.setLocale("pl"));
        expect(i18n.locale).toBe("pl");
        expect(i18n.t("menu.start")).toBe("Graj");
        expect(subpkgCalls).toEqual(["i18n-pl", "i18n-pl"]);
      }),
    );
  });

  test("isolates per-App snapshots between simultaneous EditView and frozen PlayRun apps", async () => {
    const playSnapshotSource = compileCatalog({
      "menu.start": "Frozen Start",
      "help.braces": "Frozen",
      "hud.eggs": "{count, plural, other {# frozen}}",
      "who.title": "{role, select, boss {Boss} other {Mob}}",
      "both.params": "{role, select, boss {Boss} other {Mob}}: {count, number}",
    });
    const playSnapshotPl = compileCatalog({
      "menu.start": "Zamrożony Start",
    });

    const editApp = buildTestApp(
      createApp()
        .use(assetsPlugin)
        .use(i18nPlugin(CompactText, { sourceCatalog: COMPACT_SOURCE })),
    );
    const playApp = buildTestApp(
      createApp()
        .use(assetsPlugin)
        .use(
          i18nPlugin(CompactText, {
            sourceCatalog: playSnapshotSource,
            localeCatalogs: { pl: playSnapshotPl },
          }),
        ),
    );

    const editI18n = editApp.get(CompactText);
    const playI18n = playApp.get(CompactText);
    await playI18n.setLocale("pl");
    const playVersionBefore = playI18n.version;

    // Live-updating EditView snapshot must not affect PlayRun.
    editI18n.replaceCatalog(
      "en",
      compileCatalog({
        "menu.start": "Live Edited Start",
        "help.braces": "Live",
        "hud.eggs": "{count, plural, other {# live}}",
        "who.title": "{role, select, boss {Boss} other {Mob}}",
        "both.params": "{role, select, boss {Boss} other {Mob}}: {count, number}",
      }),
    );
    expect(editI18n.t("menu.start")).toBe("Live Edited Start");
    expect(playI18n.t("menu.start")).toBe("Zamrożony Start");
    expect(playI18n.version).toBe(playVersionBefore);
  });

  test("replaceCatalog enforces baseContract by default, while allowContractChange updates activeContract per instance", async () => {
    const editApp = buildTestApp(createApp().use(assetsPlugin).use(i18nPlugin(CompactText)));
    const peerApp = buildTestApp(createApp().use(assetsPlugin).use(i18nPlugin(CompactText)));
    const editI18n = editApp.get(CompactText);
    const peerI18n = peerApp.get(CompactText);

    const expandedSource = compileCatalog({
      "menu.start": "Start",
      "hud.eggs": "{count, plural, other {# eggs}}",
      "who.title": "{role, select, boss {Boss} other {Mob}}",
      "both.params": "{role, select, boss {Boss} other {Mob}}: {count, number}",
      "shop.weapons.sword": "Iron Sword",
      "shop.price": "{gold, number}G",
    });

    // 1. Default replaceCatalog on source rejects adding/removing keys (preserves immutable baseContract).
    expect(() => editI18n.replaceCatalog("en", expandedSource)).toThrow(
      /unknown key "shop\.price" not present in defined source catalog/,
    );
    expect(() => editI18n.replaceCatalog("en", compileCatalog({ "menu.start": "Start" }))).toThrow(
      /missing defined source key/,
    );
    expect(editI18n.t("help.braces")).toBe("Type {name} - it's easy");

    // 2. Malformed compact source is still rejected even with allowContractChange: true, without corrupting state.
    expect(() =>
      editI18n.replaceCatalog(
        "en",
        { "shop.bad": [[99, "x"]] as never },
        { allowContractChange: true },
      ),
    ).toThrow();
    expect(editI18n.t("help.braces")).toBe("Type {name} - it's easy");

    // 3. allowContractChange: true on source accepts added/removed keys and updates activeContract for this instance.
    editI18n.replaceCatalog("en", expandedSource, { allowContractChange: true });
    expect(editI18n.message("shop.weapons.sword")).toBe("Iron Sword");
    expect(editI18n.message("shop.price", { gold: 42 })).toBe("42G");
    expect(() => editI18n.message("help.braces")).toThrow(/no message "help\.braces"/);

    // 4. Subsequent translation replaceCatalog on the same instance validates against the updated activeContract.
    editI18n.replaceCatalog(
      "pl",
      compileCatalog({
        "menu.start": "Graj",
        "shop.weapons.sword": "Żelazny Miecz",
        "shop.price": "{gold, number} zł",
      }),
    );
    await editI18n.setLocale("pl");
    expect(editI18n.message("shop.weapons.sword")).toBe("Żelazny Miecz");
    expect(editI18n.message("shop.price", { gold: 12 })).toBe("12 zł");

    // Non-source locale still validates against activeContract even if allowContractChange is passed.
    expect(() =>
      editI18n.replaceCatalog("pl", compileCatalog({ "shop.price": "{gold, date, short}" }), {
        allowContractChange: true,
      }),
    ).toThrow(/shop\.price/);

    // 5. Peer App instance remains completely isolated on its own immutable baseContract.
    expect(peerI18n.t("help.braces")).toBe("Type {name} - it's easy");
    expect(() => peerI18n.message("shop.weapons.sword")).toThrow(
      /no message "shop\.weapons\.sword"/,
    );
  });

  test("source contract changes immediately filter stale active translations and reject in-flight stale loads", async () => {
    // Part A: Active loaded + overridden translations drop deleted keys & incompatible renamed params immediately.
    const plPayload = compileCatalog({
      "menu.start": "Graj",
      "help.braces": "Stary tekst",
      "hud.eggs": "{count, plural, one {# jajko} other {# jajek}}",
    });
    const app = buildTestApp(
      createApp()
        .use(assetsPlugin)
        .use(
          i18nPlugin(CompactText, {
            files: {
              loadSubpackage: () => Effect.void,
              fetchText: () => Effect.succeed(JSON.stringify(plPayload)),
            },
          }),
        ),
    );
    const i18n = app.get(CompactText);
    await i18n.setLocale("pl");
    expect(i18n.t("menu.start")).toBe("Graj");
    expect(i18n.t("help.braces")).toBe("Stary tekst");
    expect(i18n.t("hud.eggs", { count: 1 })).toBe("1 jajko");

    // Also populate overrides on "pl" to verify BOTH overrides and loadedByLocale are filtered.
    i18n.replaceCatalog("pl", plPayload);
    expect(i18n.t("help.braces")).toBe("Stary tekst");

    // Delete "help.braces" and rename hud.eggs param from {count} to {eggs}.
    i18n.replaceCatalog(
      "en",
      compileCatalog({
        "menu.start": "Start",
        "hud.eggs": "{eggs, plural, one {# egg} other {# eggs}}",
        "who.title": "{role, select, boss {Boss} other {Mob}}",
        "both.params": "{role, select, boss {Boss} other {Mob}}: {count, number}",
      }),
      { allowContractChange: true },
    );

    // Unchanged compatible key remains in Polish.
    expect(i18n.t("menu.start")).toBe("Graj");
    // Deleted key is immediately gone from both source and active Polish translation.
    expect(() => i18n.message("help.braces")).toThrow(/no message "help\.braces"/);
    // Renamed param drops stale Polish {count} entry so rendering with {eggs} falls back cleanly to source.
    expect(i18n.message("hud.eggs", { eggs: 3 })).toBe("3 eggs");

    // Part B: In-flight async setLocale started before contract change is rejected on arrival.
    let resolvePendingFetch: ((text: string) => void) | undefined;
    let fetchCount = 0;
    const updatedPlPayload = compileCatalog({
      "menu.start": "Graj Nowe",
      "hud.eggs": "{eggs, plural, one {# nowe jajko} other {# nowych jajek}}",
    });
    const asyncApp = buildTestApp(
      createApp()
        .use(assetsPlugin)
        .use(
          i18nPlugin(CompactText, {
            files: {
              loadSubpackage: () => Effect.void,
              fetchText: () =>
                Effect.promise(
                  () =>
                    new Promise<string>((resolve) => {
                      fetchCount++;
                      if (fetchCount === 1) {
                        resolvePendingFetch = resolve;
                      } else {
                        resolve(JSON.stringify(updatedPlPayload));
                      }
                    }),
                ),
            },
          }),
        ),
    );
    const asyncI18n = asyncApp.get(CompactText);
    const inflightSwitch = asyncI18n.setLocale("pl");
    expect(resolvePendingFetch).toBeDefined();

    // Mutate source contract while "pl" fetch is still pending.
    asyncI18n.replaceCatalog(
      "en",
      compileCatalog({
        "menu.start": "Start",
        "hud.eggs": "{eggs, plural, one {# egg} other {# eggs}}",
        "who.title": "{role, select, boss {Boss} other {Mob}}",
        "both.params": "{role, select, boss {Boss} other {Mob}}: {count, number}",
      }),
      { allowContractChange: true },
    );

    // Resolve stale fetch -> MUST reject and NOT switch locale or poison cache.
    resolvePendingFetch!(JSON.stringify(plPayload));
    await expect(inflightSwitch).rejects.toThrow(/source contract changed/);
    expect(asyncI18n.locale).toBe("en");
    expect(asyncI18n.message("hud.eggs", { eggs: 2 })).toBe("2 eggs");

    // Fresh setLocale("pl") under the new contractVersion misses old cache and succeeds cleanly.
    await asyncI18n.setLocale("pl");
    expect(asyncI18n.locale).toBe("pl");
    expect(asyncI18n.t("menu.start")).toBe("Graj Nowe");
    expect(asyncI18n.message("hud.eggs", { eggs: 1 })).toBe("1 nowe jajko");
  });

  test("I18nSourceOverride supplies per-App frozen source catalog to direct i18nLayer and dependent Layers", async () => {
    const frozenSource = compileCatalog({
      "menu.start": "Frozen Override Start",
      "help.braces": "Frozen '{'x'}'",
      "hud.eggs": "{count, plural, other {# frozen eggs}}",
      "who.title": "{role, select, boss {Boss} other {Mob}}",
      "both.params": "{role, select, boss {Boss} other {Mob}}: {count, number}",
    });

    // 1. Direct builder.layer(i18nLayer(...)) + dependent Layer reading I18n during Layer construction.
    let cachedAtLayerBuild = "";
    let formattedAtLayerBuild = "";
    const eagerConsumer = Layer.effectDiscard(
      Effect.gen(function* () {
        const i18n = yield* CompactText;
        cachedAtLayerBuild = i18n.t("menu.start");
        formattedAtLayerBuild = i18n.t("hud.eggs", { count: 3 });
      }),
    );

    await runTest(
      Effect.gen(function* () {
        yield* buildApp(
          createApp()
            .use(assetsPlugin)
            .layer(Layer.succeed(I18nSourceOverride, frozenSource))
            .layer(i18nLayer(CompactText))
            .layer(eagerConsumer),
        );
        expect(cachedAtLayerBuild).toBe("Frozen Override Start");
        expect(formattedAtLayerBuild).toBe("3 frozen eggs");
      }),
    );

    // 2. i18nPlugin(...) also consumes I18nSourceOverride and exposes it via app.get() and startup.
    let seenInStartup = "";
    await runTest(
      Effect.gen(function* () {
        const app = yield* buildApp(
          createApp()
            .use(assetsPlugin)
            .layer(Layer.succeed(I18nSourceOverride, frozenSource))
            .use(i18nPlugin(CompactText))
            .startup((world) => {
              seenInStartup = world.get(CompactText).t("menu.start");
            }),
        );
        expect(seenInStartup).toBe("Frozen Override Start");
        expect(app.get(CompactText).t("menu.start")).toBe("Frozen Override Start");
      }),
    );

    // Invalid override violating baseContract must fail app build explicitly.
    await expect(
      runTest(
        buildApp(
          createApp()
            .use(assetsPlugin)
            .layer(
              Layer.succeed(I18nSourceOverride, {
                ...COMPACT_SOURCE,
                "menu.start": ["Bad ", [1, "hero"]],
              }),
            )
            .layer(i18nLayer(CompactText)),
        ),
      ),
    ).rejects.toThrow(/changes parameter contract/);
  });

  test("public @takten/i18n compact consumer bundle contains zero compiler.ts, message.ts, or ICU parser", async () => {
    const root = mkdtempSync(join(tmpdir(), "i18n-bundle-"));
    try {
      mkdirSync(join(root, "node_modules/@takten"), { recursive: true });
      symlinkSync(join(import.meta.dir, ".."), join(root, "node_modules/@takten/i18n"), "dir");
      const consumer = join(root, "consumer.ts");
      writeFileSync(
        consumer,
        `import { PSEUDO_LOCALE, defineI18n, i18nLayer, i18nPlugin } from "@takten/i18n";
export const Texts = defineI18n<{ readonly start: never }>()({
  source: "en",
  catalog: { start: "Start" },
  locales: { pl: "@locale/pl.json" },
  subpackages: { pl: "i18n-pl" },
});
export const plugin = i18nPlugin(Texts);
export const layer = i18nLayer(Texts);
export const pseudo = PSEUDO_LOCALE;
`,
      );
      const built = await Bun.build({
        entrypoints: [consumer],
        minify: true,
        external: [
          "@takten/assets",
          "@takten/core",
          "@takten/platform",
          "@takten/signals",
          "effect",
        ],
        metafile: true,
      });
      expect(built.success).toBe(true);
      expect(built.metafile).toBeDefined();
      const inputs = Object.keys(built.metafile!.inputs);
      expect(inputs.some((p) => p.includes("compiler.ts"))).toBe(false);
      expect(inputs.some((p) => p.includes("message.ts"))).toBe(false);
      const output = await built.outputs[0]!.text();
      expect(output).not.toContain("parseMessage");
      expect(output).not.toContain("needs a branch");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/** Type-level contract tests for MessageKeyFor & union t() signatures (checked by tsc). */
void (() => {
  type AssertExact<A, B> =
    (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : never;

  // 1. MessageKeyFor zero-param & exact param matching
  const _noParam: AssertExact<
    MessageKeyFor<CompactParamsMap, never>,
    "menu.start" | "help.braces"
  > = true;
  const _countOnly: AssertExact<
    MessageKeyFor<CompactParamsMap, { readonly count: number }>,
    "hud.eggs"
  > = true;
  // 2. Union with excess key on any branch is rejected via distributed KeysOfUnion<Params>
  const _excessKeyUnion: AssertExact<
    MessageKeyFor<
      CompactParamsMap,
      { readonly count: number } | { readonly count: number; readonly extra: string }
    >,
    never
  > = true;
  // 3. Union attempting cross-branch key assembly is rejected
  const _crossBranchUnion: AssertExact<
    MessageKeyFor<CompactParamsMap, { readonly count: number } | { readonly role: string }>,
    never
  > = true;
  void [_noParam, _countOnly, _excessKeyUnion, _crossBranchUnion];

  // 4. I18n<P>.t(k, params) union intersection & banning mixed 0-param + parameterized keys
  const i18n = {} as I18n<CompactParamsMap, "en" | "pl">;
  const zeroUnion = "menu.start" as "menu.start" | "help.braces";
  i18n.t(zeroUnion);
  // @ts-expect-error Zero-param union takes no arguments.
  i18n.t(zeroUnion, {});

  const paramUnion = "hud.eggs" as "hud.eggs" | "who.title";
  i18n.t(paramUnion, { count: 1, role: "boss" });
  // @ts-expect-error Union of parameterized keys requires intersection of all branches' params.
  i18n.t(paramUnion, { count: 1 });
  // @ts-expect-error Union of parameterized keys requires intersection of all branches' params.
  i18n.t(paramUnion, { role: "boss" });

  const mixedUnion = "menu.start" as "menu.start" | "hud.eggs";
  // @ts-expect-error Mixing zero-param and parameterized keys in a union is forbidden.
  i18n.t(mixedUnion);
  // @ts-expect-error Mixing zero-param and parameterized keys in a union is forbidden.
  i18n.t(mixedUnion, { count: 1 });
});
