import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import { renderCompactMessage } from "./compact";
import {
  MAX_DATE_MS,
  compileCatalog,
  compileMessage,
  extractCatalogContract,
  extractParamContract,
  generateMessagesModule,
  matchingKeysForContract,
  mergeEffectiveCatalog,
  messageKeyGroupName,
  messageTextsFromEffective,
  messagesBridgeContractHash,
  messagesBridgeContractInput,
  parseMessage,
  previewMessage,
  reportCatalog,
  resolveEffectiveLocales,
  validateOverlay,
  validateSceneMessageParams,
  validateTranslationCatalog,
} from "./compiler";
import { createFormats } from "./formats";

describe("parseMessage & extractParamContract", () => {
  test("extracts sorted param contracts and narrows text+number and text+select within one message", () => {
    const ast = parseMessage(
      "{who} ({who, select, boss {Boss} other {Mob}}): {n} / {n, plural, one {# hit} other {# hits}} on {at, date, short}",
    );
    expect({ ...extractParamContract(ast) }).toEqual({
      at: "date",
      n: "number",
      who: "select",
    });
  });

  test("rejects incompatible intra-message parameter reuse right at parseMessage", () => {
    expect(() => parseMessage("{x, number} {x, date}")).toThrow(/both number and date/);
    expect(() => parseMessage("{x, number} {x, select, a {A} other {B}}")).toThrow(
      /both number and select/,
    );
    expect(() => parseMessage("{x} {x, date}")).toThrow(/both text and date/);
    expect(() => parseMessage("{x, select, a {A} other {B}} {x, time}")).toThrow(
      /both select and date/,
    );
  });
});

describe("compileMessage & CompactCatalog", () => {
  test("compiles plain text with escaped ICU braces into decoded literal strings (no raw ICU)", () => {
    const compiled = compileMessage("Type '{'name'}' and '#' - it's easy");
    expect(compiled).toBe("Type {name} and # - it's easy");
    expect(typeof compiled).toBe("string");
  });

  test("compiles parameterized messages into compact tuples and renders identically", () => {
    const catalog = compileCatalog({
      "menu.start": "Start",
      "help.braces": "Use '{'x'}'",
      "hud.eggs": "{count, plural, =0 {No eggs} one {# egg} other {# eggs}} in {room}",
      "upgrade.pepper": "Fire rate +{bonus, number, percent} ({tier, number, integer})",
      "who.title": "{role, select, boss {Boss} other {Guard}}",
      "save.at": "Saved {day, date, short} {at, time, short}",
    });

    expect(catalog["menu.start"]).toBe("Start");
    expect(catalog["help.braces"]).toBe("Use {x}");
    expect(catalog["hud.eggs"]).toEqual([
      [
        4,
        "count",
        [
          ["=0", ["No eggs"]],
          ["one", [[2, "count"], " egg"]],
          ["other", [[2, "count"], " eggs"]],
        ],
      ],
      " in ",
      [1, "room"],
    ]);
    expect(catalog["upgrade.pepper"]).toEqual([
      "Fire rate +",
      [2, "bonus", { percent: true }],
      " (",
      [2, "tier", { maxDecimals: 0 }],
      ")",
    ]);

    const formats = createFormats("en");
    expect(renderCompactMessage(catalog["help.braces"]!, {}, formats)).toBe("Use {x}");
    expect(renderCompactMessage(catalog["hud.eggs"]!, { count: 0, room: "nest" }, formats)).toBe(
      "No eggs in nest",
    );
    expect(renderCompactMessage(catalog["hud.eggs"]!, { count: 2, room: "nest" }, formats)).toBe(
      "2 eggs in nest",
    );
    expect(
      renderCompactMessage(catalog["upgrade.pepper"]!, { bonus: 0.25, tier: 3.4 }, formats),
    ).toBe("Fire rate +25% (3)");
    expect(renderCompactMessage(catalog["who.title"]!, { role: "boss" }, formats)).toBe("Boss");
    expect(renderCompactMessage(catalog["who.title"]!, { role: "other-role" }, formats)).toBe(
      "Guard",
    );
  });

  test("previewMessage renders raw ICU on the fly for editor preview", () => {
    expect(previewMessage("{n, plural, =0 {无} other {# 颗}}", "zh-CN", { n: 5 })).toBe("5 颗");
  });
});

describe("targetOverlays contract freeze & effective locales", () => {
  const baseSource = {
    "menu.start": "开始游戏",
    "hud.eggs": "{count, plural, =0 {没有蛋} other {# 颗蛋}}",
    "who.title": "{role, select, boss {首领} other {近卫}}",
  } as const;
  const contract = extractCatalogContract(baseSource, "zh-CN");

  test("allows display-only overlay overrides while freezing base contract", () => {
    const resolved = resolveEffectiveLocales({
      source: "zh-CN",
      baseSource,
      locales: {
        en: {
          "menu.start": "Start",
          // Omitting unused params and using English plural categories is allowed for target locales.
          "hud.eggs": "{count, plural, one {# egg} other {# eggs}}",
          "who.title": "Champion",
        },
      },
      targetOverlay: {
        "zh-CN": {
          "menu.start": "开始冒险",
          "hud.eggs": "{count, plural, =0 {暂无蛋} other {共 # 颗蛋}}",
        },
        en: {
          "menu.start": "Play Now",
        },
      },
    });

    expect(resolved.contract).toEqual(contract);
    expect(resolved.effectiveSource["menu.start"]).toBe("开始冒险");
    expect(resolved.effectiveSource["who.title"]).toBe("{role, select, boss {首领} other {近卫}}");
    expect(resolved.effectiveLocales.en?.["menu.start"]).toBe("Play Now");
  });

  test("rejects adding unknown keys, deleting/emptying keys, or changing param contract in overlays", () => {
    const addIssues = validateOverlay(
      contract,
      { "wechat.only": "渠道独有" },
      { locale: "zh-CN", isSourceLocale: true, file: "locales/zh-CN.wechat.messages" },
    );
    expect(addIssues.map((i) => i.code)).toEqual(["overlay-unknown-key"]);

    const emptyIssues = validateOverlay(
      contract,
      { "menu.start": "" },
      { locale: "zh-CN", isSourceLocale: true },
    );
    expect(emptyIssues.map((i) => i.code)).toEqual(["overlay-empty-value"]);

    const nullIssues = validateOverlay(
      contract,
      { "menu.start": null },
      { locale: "zh-CN", isSourceLocale: true },
    );
    expect(nullIssues.map((i) => i.code)).toEqual(["overlay-invalid-value"]);

    // Source overlay removing param, adding param, or changing param kind must all be rejected.
    const dropParam = validateOverlay(
      contract,
      { "hud.eggs": "没有参数了" },
      { locale: "zh-CN", isSourceLocale: true },
    );
    expect(dropParam.map((i) => i.code)).toEqual(["overlay-contract-mismatch"]);

    const widenParam = validateOverlay(
      contract,
      { "hud.eggs": "共 {count} 颗蛋" },
      { locale: "zh-CN", isSourceLocale: true },
    );
    expect(widenParam.map((i) => i.code)).toEqual(["overlay-contract-mismatch"]);

    const addParam = validateOverlay(
      contract,
      { "menu.start": "开始 {hero}" },
      { locale: "zh-CN", isSourceLocale: true },
    );
    expect(addParam.map((i) => i.code)).toEqual(["overlay-contract-mismatch"]);

    // mergeEffectiveCatalog & resolveEffectiveLocales throw explicitly on overlay violations.
    expect(() =>
      mergeEffectiveCatalog(
        baseSource,
        { "menu.start": "" },
        { baseContract: contract, locale: "zh-CN", isSourceLocale: true },
      ),
    ).toThrow(/cannot delete or empty key "menu\.start"/);

    expect(() =>
      resolveEffectiveLocales({
        source: "zh-CN",
        baseSource,
        locales: { en: { "menu.start": "Start" } },
        targetOverlay: { ja: { "menu.start": "開始" } },
      }),
    ).toThrow(/unknown locale "ja"/);
  });

  test("validateTranslationCatalog catches unknown keys, missing other, unknown params, and incompatible kinds", () => {
    const issues = validateTranslationCatalog(
      contract,
      {
        "stale.key": "Old",
        "menu.start": "",
        "hud.eggs": "{count, date, short}",
        "who.title": "{role, select, boss {Boss}}",
      },
      { locale: "en", file: "locales/en.messages" },
    );
    expect(issues.map((i) => [i.key, i.code])).toEqual([
      ["hud.eggs", "incompatible-param"],
      ["stale.key", "unknown-key"],
      ["who.title", "invalid-message"],
    ]);

    const report = reportCatalog(
      baseSource,
      JSON.stringify({
        "stale.key": "Old",
        "deleted.empty": "",
        "menu.start": "",
        "hud.eggs": "{count, plural, other {#}} {extra}",
      }),
      "en.messages",
    );
    expect(report.unknown).toEqual(["stale.key"]);
    expect(report.missing).toEqual(["menu.start", "who.title"]);
    expect(report.invalid.map((i) => i.key)).toEqual(["hud.eggs"]);

    // Normal translation files skip empty "" entries even for deleted source keys (matching session normalization).
    expect(
      validateTranslationCatalog(
        contract,
        { "deleted.empty": "", "menu.start": "Start" },
        { locale: "en", file: "locales/en.messages" },
      ),
    ).toEqual([]);
    const resolvedWithDeletedEmpty = resolveEffectiveLocales({
      source: "zh-CN",
      baseSource,
      locales: { en: { "deleted.empty": "", "menu.start": "Start" } },
    });
    expect(Object.hasOwn(resolvedWithDeletedEmpty.effectiveLocales.en!, "deleted.empty")).toBe(
      false,
    );
    expect(resolvedWithDeletedEmpty.effectiveLocales.en?.["menu.start"]).toBe("Start");

    // targetOverlays remain strict: empty strings and unknown keys are still rejected.
    expect(
      validateOverlay(
        contract,
        { "deleted.empty": "" },
        { locale: "en", isSourceLocale: false },
      ).map((i) => i.code),
    ).toEqual(["overlay-unknown-key"]);
    expect(
      validateOverlay(contract, { "menu.start": "" }, { locale: "en", isSourceLocale: false }).map(
        (i) => i.code,
      ),
    ).toEqual(["overlay-empty-value"]);
  });

  test("messageTextsFromEffective includes targetOverlay characters for font subsetting", () => {
    const resolved = resolveEffectiveLocales({
      source: "zh-CN",
      baseSource: {
        "menu.start": "开始游戏",
        "hud.eggs": "{count, plural, =0 {无蛋} other {# 蛋}}",
      },
      locales: {
        en: {
          "menu.start": "Start",
        },
      },
      targetOverlay: {
        "zh-CN": {
          "menu.start": "启程闯关",
        },
        en: {
          "menu.start": "Embark",
        },
      },
    });
    const texts = messageTextsFromEffective(resolved, {
      sourceFile: "locales/zh-CN.messages",
      localeFiles: { en: "locales/en.messages" },
    });
    const zhStart = texts.find((t) => t.locale === "zh-CN" && t.key === "menu.start");
    const enStart = texts.find((t) => t.locale === "en" && t.key === "menu.start");
    expect(zhStart?.text).toBe("启程闯关");
    expect(enStart?.text).toBe("Embark");
    expect(enStart?.file).toBe("locales/en.messages");
  });
});

describe("validateSceneMessageParams", () => {
  const contract = extractCatalogContract({
    "menu.start": "Start",
    "hud.eggs": "{count, plural, one {# egg} other {# eggs}} in {room}",
    "save.at": "Saved {day, date, short}",
    "who.title": "{role, select, boss {Boss} other {Mob}}",
  });

  test("accepts valid params and rejects missing, excess, malformed, and out-of-range dates (9e15)", () => {
    expect(validateSceneMessageParams(contract, "menu.start", "")).toEqual([]);
    expect(validateSceneMessageParams(contract, "menu.start", undefined)).toEqual([]);
    expect(
      validateSceneMessageParams(contract, "hud.eggs", JSON.stringify({ count: 3, room: "nest" })),
    ).toEqual([]);
    expect(
      validateSceneMessageParams(contract, "hud.eggs", JSON.stringify({ count: 3, room: 42 })),
    ).toEqual([]);
    expect(
      validateSceneMessageParams(contract, "save.at", JSON.stringify({ day: MAX_DATE_MS })),
    ).toEqual([]);
    expect(
      validateSceneMessageParams(contract, "save.at", JSON.stringify({ day: -MAX_DATE_MS })),
    ).toEqual([]);

    // Missing key
    expect(validateSceneMessageParams(contract, "nope", "").map((i) => i.code)).toEqual([
      "missing-key",
    ]);
    // Missing required params when params is empty
    expect(validateSceneMessageParams(contract, "hud.eggs", "").map((i) => i.param)).toEqual([
      "count",
      "room",
    ]);
    // Excess unknown param
    expect(
      validateSceneMessageParams(contract, "menu.start", JSON.stringify({ extra: 1 })).map(
        (i) => i.code,
      ),
    ).toEqual(["unknown-param"]);
    // Out-of-range ECMAScript Date (9e15 & -9e15 & string)
    for (const bad of [9e15, -9e15, "2026-01-01", null]) {
      const issues = validateSceneMessageParams(contract, "save.at", JSON.stringify({ day: bad }));
      expect(issues.map((i) => i.code)).toEqual(["invalid-param-value"]);
    }
    // Wrong primitive types
    expect(
      validateSceneMessageParams(contract, "who.title", JSON.stringify({ role: 1 })).map(
        (i) => i.code,
      ),
    ).toEqual(["invalid-param-value"]);
    expect(
      validateSceneMessageParams(
        contract,
        "hud.eggs",
        JSON.stringify({ count: "1", room: true }),
      ).map((i) => i.code),
    ).toEqual(["invalid-param-value", "invalid-param-value"]);
    // Non-object / invalid JSON
    expect(validateSceneMessageParams(contract, "menu.start", "[]").map((i) => i.code)).toEqual([
      "invalid-params-json",
    ]);
    expect(validateSceneMessageParams(contract, "menu.start", "{").map((i) => i.code)).toEqual([
      "invalid-params-json",
    ]);
  });
});

describe("generateMessagesModule & bridgeContractHash", () => {
  test("groups keys matching contract assignability and generates type-safe .takten/messages.ts", () => {
    const baseSource = {
      "menu.start": "Start Game",
      "help.braces": "Enter '{'name'}'",
      "upgrade.pepper": "Fire rate +{bonus, number, percent}",
      "upgrade.generic": "Bonus {bonus}",
      "who.title": "{role, select, boss {Boss} other {Guard}}",
    };
    const contract = extractCatalogContract(baseSource, "en");

    // `{ bonus: "number" }` is assignable to both `number` and `string | number` ("text").
    expect(matchingKeysForContract(contract)).toEqual(["help.braces", "menu.start"]);
    expect(matchingKeysForContract(contract, { bonus: "number" })).toEqual([
      "upgrade.generic",
      "upgrade.pepper",
    ]);
    expect(matchingKeysForContract(contract, { bonus: "text" })).toEqual(["upgrade.generic"]);

    const code = generateMessagesModule({
      contract,
      effectiveSource: baseSource,
      locales: ["zh-CN", "ja"],
      localeSubpackages: { "zh-CN": "i18n-zh" },
      paramGroups: [{ bonus: "number" }],
      generatedFrom: "locales/en.messages",
    });

    expect(code).toContain("MESSAGE_KEYS_NO_PARAM");
    expect(code).toContain(messageKeyGroupName({ bonus: "number" }));
    expect(code).toContain('"help.braces": "Enter {name}"');
    // No raw ICU escaped braces in generated sourceCatalog.
    expect(code).not.toContain("'{'");

    // Verify generated module compiles cleanly with strict tsc!
    const root = mkdtempSync(join(tmpdir(), "i18n-gen-"));
    try {
      const engine = join(import.meta.dir, "../../..");
      writeFileSync(join(root, "messages.ts"), code);
      writeFileSync(
        join(root, "check.ts"),
        `import type {} from "@takten/assets";
import { defineI18n, i18nPlugin } from "@takten/i18n";
import {
  MESSAGE_KEYS_NO_PARAM,
  localePaths,
  localeSubpackages,
  sourceCatalog,
  type MessageKeyFor,
  type MessageParamsMap,
} from "./messages";

declare module "@takten/assets" {
  interface AssetPathMap {
    locale: "ja";
  }
}

export { i18nPlugin };

export const Texts = defineI18n<MessageParamsMap>()({
  source: "en",
  catalog: sourceCatalog,
  locales: localePaths,
  subpackages: localeSubpackages,
});

export const noParamKey: MessageKeyFor<never> = MESSAGE_KEYS_NO_PARAM[0];
`,
      );
      writeFileSync(
        join(root, "tsconfig.json"),
        JSON.stringify({
          extends: join(engine, "../tsconfig.json"),
          compilerOptions: {
            types: [],
            paths: {
              "@takten/i18n": [join(import.meta.dir, "index.ts")],
              "@takten/assets": [join(engine, "assets/src/index.ts")],
              "@takten/core": [join(engine, "core/src/index.ts")],
              "@takten/platform": [join(engine, "platform/src/index.ts")],
              "@takten/signals": [join(engine, "signals/src/index.ts")],
            },
          },
          include: ["messages.ts", "check.ts"],
          exclude: [],
        }),
      );
      const tsc = join(engine, "../node_modules/typescript/bin/tsc");
      const run = Bun.spawnSync([
        process.execPath,
        tsc,
        "-p",
        root,
        "--noEmit",
        "--pretty",
        "false",
      ]);
      const errors = run.stdout
        .toString()
        .split("\n")
        .filter(
          (line) =>
            line.includes("features/i18n/") ||
            line.includes("messages.ts") ||
            line.includes("check.ts"),
        );
      expect(errors).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("bridgeContractHash ignores display text changes and reacts to key, param, and subpackage changes", () => {
    const c1 = extractCatalogContract({ "menu.start": "Start", "hud.eggs": "{n, number} eggs" });
    const c2 = extractCatalogContract({ "menu.start": "Play!", "hud.eggs": "{n, number} items" });
    const c3 = extractCatalogContract({ "menu.start": "Start", "hud.eggs": "{n} eggs" });
    const c4 = extractCatalogContract({ "menu.start": "Start" });

    const base = {
      source: "en",
      contract: c1,
      locales: ["zh-CN"],
      localeSubpackages: { "zh-CN": "i18n-zh" },
    };
    const textOnly = { ...base, contract: c2 };
    const paramChanged = { ...base, contract: c3 };
    const keyRemoved = { ...base, contract: c4 };
    const subpkgChanged = { ...base, localeSubpackages: {} };

    expect(messagesBridgeContractInput(base)).toBe(messagesBridgeContractInput(textOnly));
    expect(messagesBridgeContractHash(base)).toBe(messagesBridgeContractHash(textOnly));
    expect(messagesBridgeContractHash(base)).not.toBe(messagesBridgeContractHash(paramChanged));
    expect(messagesBridgeContractHash(base)).not.toBe(messagesBridgeContractHash(keyRemoved));
    expect(messagesBridgeContractHash(base)).not.toBe(messagesBridgeContractHash(subpkgChanged));
  });

  test("rejects empty base source messages consistently and preserves __proto__ keys and params end-to-end", async () => {
    expect(() => extractCatalogContract({ a: "" }, "en")).toThrow(/source message cannot be empty/);
    expect(() =>
      resolveEffectiveLocales({
        source: "en",
        baseSource: { a: "" },
        locales: {},
      }),
    ).toThrow(/source message cannot be empty/);

    const baseSource = JSON.parse('{"__proto__":"Value {__proto__}","plain":"Plain"}') as Record<
      string,
      string
    >;
    const zhLocale = JSON.parse('{"__proto__":"Translated {__proto__}"}') as Record<string, string>;
    const resolved = resolveEffectiveLocales({
      source: "en",
      baseSource,
      locales: { "zh-CN": zhLocale },
    });

    expect(Object.hasOwn(resolved.contract, "__proto__")).toBe(true);
    expect(Object.hasOwn(resolved.contract["__proto__"]!, "__proto__")).toBe(true);
    expect(resolved.contract["__proto__"]!["__proto__"]).toBe("text");
    expect(Object.hasOwn(resolved.effectiveSource, "__proto__")).toBe(true);
    expect(Object.hasOwn(resolved.effectiveLocales["zh-CN"]!, "__proto__")).toBe(true);

    const code = generateMessagesModule({
      contract: resolved.contract,
      effectiveSource: resolved.effectiveSource,
      locales: ["zh-CN"],
    });
    expect(code).toContain('["__proto__"]:');

    // Verify generated module executes cleanly and preserves __proto__ as an own key.
    const root = mkdtempSync(join(tmpdir(), "i18n-proto-"));
    try {
      const modPath = join(root, "messages.ts");
      writeFileSync(modPath, code);
      const mod = (await import(modPath)) as { sourceCatalog: Record<string, unknown> };
      expect(Object.hasOwn(mod.sourceCatalog, "__proto__")).toBe(true);
      expect(Object.getPrototypeOf(mod.sourceCatalog)).toBe(Object.prototype);
      const rendered = renderCompactMessage(
        mod.sourceCatalog["__proto__"] as ReturnType<typeof compileMessage>,
        JSON.parse('{"__proto__":"ok"}') as Record<string, string>,
        createFormats("en"),
      );
      expect(rendered).toBe("Value ok");
      // Missing prototype-named param must throw rather than reading Object.prototype.toString.
      expect(() =>
        renderCompactMessage(compileMessage("Hi {toString}"), {}, createFormats("en")),
      ).toThrow(/parameter "toString" is missing/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
