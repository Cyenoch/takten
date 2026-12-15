import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CATPPUCCIN_MOCHA } from "../../../desktop/src/shell/catppuccin";
import {
  buildCatppuccinMonacoTheme,
  registerMonacoThemes,
  resolveMonacoThemeName,
  syncMonacoTheme,
  TAKTEN_CATPPUCCIN_THEMES,
  TAKTEN_DARK_THEME,
  TAKTEN_LIGHT_THEME,
  TAKTEN_MONACO_THEMES,
  type LoadedMonaco,
} from "../client/code/monacoLoader";
import { editorStyles } from "../styles";
import { CATPPUCCIN, hexToInt, type CatppuccinToken, type ThemeFlavor } from "./catppuccin";
import type * as ThemeModule from "./theme";
import type { color as ColorTokens, palette as PaletteTokens } from "./tokens.stylex";

const OFFICIAL_CATPPUCCIN_V1_8_0: Readonly<
  Record<ThemeFlavor, Readonly<Record<CatppuccinToken, string>>>
> = {
  mocha: {
    rosewater: "#f5e0dc",
    flamingo: "#f2cdcd",
    pink: "#f5c2e7",
    mauve: "#cba6f7",
    red: "#f38ba8",
    maroon: "#eba0ac",
    peach: "#fab387",
    yellow: "#f9e2af",
    green: "#a6e3a1",
    teal: "#94e2d5",
    sky: "#89dceb",
    sapphire: "#74c7ec",
    blue: "#89b4fa",
    lavender: "#b4befe",
    text: "#cdd6f4",
    subtext1: "#bac2de",
    subtext0: "#a6adc8",
    overlay2: "#9399b2",
    overlay1: "#7f849c",
    overlay0: "#6c7086",
    surface2: "#585b70",
    surface1: "#45475a",
    surface0: "#313244",
    base: "#1e1e2e",
    mantle: "#181825",
    crust: "#11111b",
  },
  macchiato: {
    rosewater: "#f4dbd6",
    flamingo: "#f0c6c6",
    pink: "#f5bde6",
    mauve: "#c6a0f6",
    red: "#ed8796",
    maroon: "#ee99a0",
    peach: "#f5a97f",
    yellow: "#eed49f",
    green: "#a6da95",
    teal: "#8bd5ca",
    sky: "#91d7e3",
    sapphire: "#7dc4e4",
    blue: "#8aadf4",
    lavender: "#b7bdf8",
    text: "#cad3f5",
    subtext1: "#b8c0e0",
    subtext0: "#a5adcb",
    overlay2: "#939ab7",
    overlay1: "#8087a2",
    overlay0: "#6e738d",
    surface2: "#5b6078",
    surface1: "#494d64",
    surface0: "#363a4f",
    base: "#24273a",
    mantle: "#1e2030",
    crust: "#181926",
  },
  frappe: {
    rosewater: "#f2d5cf",
    flamingo: "#eebebe",
    pink: "#f4b8e4",
    mauve: "#ca9ee6",
    red: "#e78284",
    maroon: "#ea999c",
    peach: "#ef9f76",
    yellow: "#e5c890",
    green: "#a6d189",
    teal: "#81c8be",
    sky: "#99d1db",
    sapphire: "#85c1dc",
    blue: "#8caaee",
    lavender: "#babbf1",
    text: "#c6d0f5",
    subtext1: "#b5bfe2",
    subtext0: "#a5adce",
    overlay2: "#949cbb",
    overlay1: "#838ba7",
    overlay0: "#737994",
    surface2: "#626880",
    surface1: "#51576d",
    surface0: "#414559",
    base: "#303446",
    mantle: "#292c3c",
    crust: "#232634",
  },
  latte: {
    rosewater: "#dc8a78",
    flamingo: "#dd7878",
    pink: "#ea76cb",
    mauve: "#8839ef",
    red: "#d20f39",
    maroon: "#e64553",
    peach: "#fe640b",
    yellow: "#df8e1d",
    green: "#40a02b",
    teal: "#179299",
    sky: "#04a5e5",
    sapphire: "#209fb5",
    blue: "#1e66f5",
    lavender: "#7287fd",
    text: "#4c4f69",
    subtext1: "#5c5f77",
    subtext0: "#6c6f85",
    overlay2: "#7c7f93",
    overlay1: "#8c8fa1",
    overlay0: "#9ca0b0",
    surface2: "#acb0be",
    surface1: "#bcc0cc",
    surface0: "#ccd0da",
    base: "#eff1f5",
    mantle: "#e6e9ef",
    crust: "#dce0e8",
  },
};

function relativeLuminance(hex: string): number {
  const value = hexToInt(hex);
  const channels = [(value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff].map((c) => {
    const part = c / 255;
    return part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (channels[0] ?? 0) + 0.7152 * (channels[1] ?? 0) + 0.0722 * (channels[2] ?? 0);
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const [dark = 0, light = 0] = [relativeLuminance(fgHex), relativeLuminance(bgHex)].sort(
    (a, b) => a - b,
  );
  return (light + 0.05) / (dark + 0.05);
}

function cssRulesForClasses(css: string, classAttr: string): string {
  const classes = classAttr.split(/\s+/).filter(Boolean);
  const matched: string[] = [];
  for (const cls of classes) {
    const escaped = cls.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`\\.${escaped}(?![\\w-])[^{]*\\{[^}]*\\}`, "g");
    const hits = css.match(re);
    if (hits) matched.push(...hits);
  }
  return matched.join("\n");
}

function extractCssVarValues(cssChunk: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /(--x[\w-]+):([^;{}]+)/g;
  for (const match of cssChunk.matchAll(re)) {
    const name = match[1];
    const value = match[2];
    if (name && value) out.set(name, value.trim());
  }
  return out;
}

function resolveLightDarkSide(rawValue: string, side: "light" | "dark"): string {
  const match = rawValue.match(/^light-dark\(\s*([^,]+?)\s*,\s*([^)]+?)\s*\)$/);
  if (!match) return rawValue.trim();
  return (side === "light" ? match[1] : match[2])?.trim() ?? rawValue.trim();
}

function varNameFromRef(ref: string): string {
  const match = ref.match(/^var\((--x[\w-]+)\)$/);
  if (!match?.[1])
    throw new Error(`Expected StyleX var(...) reference, got ${JSON.stringify(ref)}`);
  return match[1];
}

interface CompiledThemeEnv {
  readonly theme: typeof ThemeModule;
  readonly color: typeof ColorTokens;
  readonly palette: typeof PaletteTokens;
  readonly css: string;
}

let tempDir = "";
let compiled: CompiledThemeEnv;

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "takten-catppuccin-test-"));
  const uiDir = import.meta.dir;
  const entry = join(tempDir, "entry.ts");
  await Bun.write(
    entry,
    `
export * as theme from ${JSON.stringify(join(uiDir, "theme.ts"))};
export { color, palette } from ${JSON.stringify(join(uiDir, "tokens.stylex.ts"))};
`,
  );
  const styles = editorStyles();
  const built = await Bun.build({
    entrypoints: [entry],
    outdir: tempDir,
    naming: "bundle.mjs",
    target: "bun",
    plugins: [styles.plugin],
  });
  if (!built.success) {
    throw new Error(built.logs.map((l) => l.message).join("\n"));
  }
  const outFile = built.outputs.find((o) => o.kind === "entry-point")?.path;
  if (!outFile) throw new Error("missing compiled theme bundle");
  const imported = (await import(outFile)) as Omit<CompiledThemeEnv, "css">;
  compiled = { ...imported, css: await styles.css() };
});

afterAll(() => (tempDir ? rm(tempDir, { recursive: true, force: true }) : Promise.resolve()));

describe("Catppuccin v1.8.0 palette & theme system", () => {
  test("defines all 4 flavors with all 26 exact Catppuccin v1.8.0 lowercase hex tokens and hexToInt", () => {
    const flavors: readonly ThemeFlavor[] = ["mocha", "macchiato", "frappe", "latte"];
    for (const flavor of flavors) {
      const actual = CATPPUCCIN[flavor];
      const expected = OFFICIAL_CATPPUCCIN_V1_8_0[flavor];
      expect(Object.keys(actual).sort()).toEqual(Object.keys(expected).sort());
      expect(Object.keys(actual)).toHaveLength(26);
      for (const [token, hex] of Object.entries(expected)) {
        const value: string = actual[token as CatppuccinToken];
        expect(value).toMatch(/^#[0-9a-f]{6}$/);
        expect(value).toBe(hex);
      }
    }

    expect(hexToInt("#1e1e2e")).toBe(0x1e1e2e);
    expect(hexToInt("#EFF1F5")).toBe(0xeff1f5);
    expect(() => hexToInt("1e1e2e")).toThrow();
    expect(() => hexToInt("#1e1e2")).toThrow();
    expect(() => hexToInt("#gggggg")).toThrow();
  });

  test("cross-package consistency: @takten/desktop CATPPUCCIN_MOCHA equals CATPPUCCIN.mocha", () => {
    const desktopMocha: Readonly<Record<string, string>> = CATPPUCCIN_MOCHA;
    const editorMocha: Readonly<Record<string, string>> = CATPPUCCIN.mocha;
    expect(desktopMocha).toEqual(editorMocha);
  });

  test("WCAG 2.1 luminance contrast passes for all compiled semantic text, button, and palette tokens in all 4 flavors", () => {
    const rootBlocks = compiled.css.match(/:root(?:,\s*\.[\w-]+)?\{[^}]+\}/g) ?? [];
    expect(rootBlocks.length).toBeGreaterThan(0);
    const rootVars = extractCssVarValues(rootBlocks.join("\n"));

    const makeFakeDoc = () =>
      ({
        documentElement: { style: { colorScheme: "" }, dataset: {} as DOMStringMap },
        body: { className: "" },
      }) as unknown as Document;

    const extractFlavorTokens = (flavor: ThemeFlavor) => {
      const doc = makeFakeDoc();
      compiled.theme.applyTheme(
        flavor === "latte" ? "light" : "dark",
        "compact",
        doc,
        flavor === "latte" ? "mocha" : flavor,
      );
      const overrideCss = cssRulesForClasses(compiled.css, doc.body.className);
      const overrideVars = extractCssVarValues(overrideCss);
      const merged = new Map(rootVars);
      for (const [k, v] of overrideVars) merged.set(k, v);
      const side = flavor === "latte" ? "light" : "dark";
      const colorVars = compiled.color as unknown as Record<string, string>;
      const paletteVars = compiled.palette as unknown as Record<string, string>;
      const readColor = (key: string): string => {
        const ref = colorVars[key];
        if (!ref) throw new Error(`Missing StyleX color ref for color.${key}`);
        const varName = varNameFromRef(ref);
        const raw = merged.get(varName);
        if (!raw) throw new Error(`Missing CSS var ${varName} for color.${key}`);
        return resolveLightDarkSide(raw, side);
      };
      const readPalette = (key: string): string => {
        const ref = paletteVars[key];
        if (!ref) throw new Error(`Missing StyleX palette ref for palette.${key}`);
        const varName = varNameFromRef(ref);
        const raw = merged.get(varName);
        if (!raw) throw new Error(`Missing CSS var ${varName} for palette.${key}`);
        return resolveLightDarkSide(raw, side);
      };
      return { readColor, readPalette };
    };

    const textTokens = [
      "ink",
      "inkSecondary",
      "muted",
      "accent",
      "prefab",
      "run",
      "error",
      "warning",
      "success",
      "info",
    ] as const;
    const paletteTokens = [
      "blue",
      "lavender",
      "sapphire",
      "sky",
      "teal",
      "green",
      "yellow",
      "peach",
      "red",
      "maroon",
      "pink",
      "mauve",
      "flamingo",
      "rosewater",
      "muted",
    ] as const;

    for (const flavor of ["latte", "mocha", "macchiato", "frappe"] as const) {
      const { readColor, readPalette } = extractFlavorTokens(flavor);
      const panelHex = readColor("panel");
      const fieldHex = readColor("field");
      const accentSoftHex = readColor("accentSoft");

      for (const token of textTokens) {
        const fg = readColor(token);
        const ratio = contrastRatio(fg, panelHex);
        expect(
          ratio,
          `${flavor} color.${String(token)} (${fg}) on panel (${panelHex})`,
        ).toBeGreaterThanOrEqual(4.5);
      }
      expect(
        contrastRatio(readColor("muted"), fieldHex),
        `${flavor} color.muted on field (${fieldHex})`,
      ).toBeGreaterThanOrEqual(4.5);

      for (const [fgKey, bgKey] of [
        ["onAccent", "accent"],
        ["onRun", "run"],
        ["onDanger", "dangerSolid"],
      ] as const) {
        const ratio = contrastRatio(readColor(fgKey), readColor(bgKey));
        expect(ratio, `${flavor} ${fgKey} on ${bgKey}`).toBeGreaterThanOrEqual(4.5);
      }

      for (const hue of paletteTokens) {
        const iconHex = readPalette(hue);
        expect(
          contrastRatio(iconHex, panelHex),
          `${flavor} palette.${String(hue)} (${iconHex}) on panel (${panelHex})`,
        ).toBeGreaterThanOrEqual(3.0);
        expect(
          contrastRatio(iconHex, accentSoftHex),
          `${flavor} palette.${String(hue)} (${iconHex}) on accentSoft (${accentSoftHex})`,
        ).toBeGreaterThanOrEqual(3.0);
      }
    }
  });

  test("applyTheme maintains 2/3/4-arg backward compatibility, sets colorScheme and dataset.flavor, and compiles StyleX classes", () => {
    const used = new Set(compiled.css.match(/(?<=var\()--x\w+/g));
    const defined = new Set(compiled.css.match(/(?<=[{;])--[\w-]+(?=:)/g));
    expect([...used].filter((name) => !defined.has(name))).toEqual([]);

    const makeDoc = (withDataset: boolean, prefersDark = false) =>
      ({
        defaultView: {
          matchMedia: () => ({ matches: prefersDark }),
        },
        documentElement: withDataset
          ? { style: { colorScheme: "" }, dataset: {} as DOMStringMap }
          : { style: { colorScheme: "" } },
        body: { className: "" },
      }) as unknown as Document;

    // 3-arg compatibility without dataset (legacy fakeDoc shape)
    const legacyDoc = makeDoc(false);
    compiled.theme.applyTheme("dark", "compact", legacyDoc);
    expect(legacyDoc.documentElement.style.colorScheme).toBe("dark");
    expect(legacyDoc.body.className).not.toBe("");

    // 4-arg flavor switching
    const compactMochaDoc = makeDoc(true);
    compiled.theme.applyTheme("dark", "compact", compactMochaDoc, "mocha");
    expect(compactMochaDoc.documentElement.style.colorScheme).toBe("dark");
    expect(compactMochaDoc.documentElement.dataset.flavor).toBe("mocha");
    expect(compactMochaDoc.body.className).not.toBe("");

    const roomyMochaDoc = makeDoc(true);
    compiled.theme.applyTheme("dark", "roomy", roomyMochaDoc, "mocha");
    expect(roomyMochaDoc.body.className).not.toBe(compactMochaDoc.body.className);

    const macchiatoDoc = makeDoc(true);
    compiled.theme.applyTheme("dark", "compact", macchiatoDoc, "macchiato");
    expect(macchiatoDoc.documentElement.dataset.flavor).toBe("macchiato");
    expect(macchiatoDoc.body.className).not.toBe(compactMochaDoc.body.className);

    const frappeDoc = makeDoc(true);
    compiled.theme.applyTheme("dark", "compact", frappeDoc, "frappe");
    expect(frappeDoc.documentElement.dataset.flavor).toBe("frappe");
    expect(frappeDoc.body.className).not.toBe(macchiatoDoc.body.className);
    expect(frappeDoc.body.className).not.toBe(compactMochaDoc.body.className);

    // system scheme clears colorScheme and honors prefers-color-scheme
    const sysDarkDoc = makeDoc(true, true);
    compiled.theme.applyTheme("system", "compact", sysDarkDoc, "frappe");
    expect(sysDarkDoc.documentElement.style.colorScheme).toBe("");
    expect(sysDarkDoc.documentElement.dataset.flavor).toBe("frappe");

    const sysLightDoc = makeDoc(true, false);
    compiled.theme.applyTheme("system", "compact", sysLightDoc, "frappe");
    expect(sysLightDoc.documentElement.style.colorScheme).toBe("");
    expect(sysLightDoc.documentElement.dataset.flavor).toBe("latte");

    // 2-arg call defaults to global document when present
    const prevDocument = (globalThis as { document?: Document }).document;
    const globalDoc = makeDoc(true);
    (globalThis as { document?: Document }).document = globalDoc;
    try {
      compiled.theme.applyTheme("light", "compact");
      expect(globalDoc.documentElement.style.colorScheme).toBe("light");
      expect(globalDoc.documentElement.dataset.flavor).toBe("latte");
      expect(globalDoc.body.className).not.toBe("");
    } finally {
      if (prevDocument === undefined) {
        delete (globalThis as { document?: Document }).document;
      } else {
        (globalThis as { document?: Document }).document = prevDocument;
      }
    }
  });

  test("Monaco theme builder and registration cover all 6 theme names with valid hex formatting", () => {
    const expectedThemeNames = [
      TAKTEN_DARK_THEME,
      TAKTEN_LIGHT_THEME,
      TAKTEN_CATPPUCCIN_THEMES.mocha,
      TAKTEN_CATPPUCCIN_THEMES.macchiato,
      TAKTEN_CATPPUCCIN_THEMES.frappe,
      TAKTEN_CATPPUCCIN_THEMES.latte,
    ];
    expect(Object.keys(TAKTEN_MONACO_THEMES).sort()).toEqual([...expectedThemeNames].sort());

    for (const flavor of ["mocha", "macchiato", "frappe", "latte"] as const) {
      const built = buildCatppuccinMonacoTheme(flavor);
      expect(built.rules.length).toBeGreaterThan(0);
      for (const rule of built.rules) {
        if (rule.foreground !== undefined) {
          expect(rule.foreground.startsWith("#")).toBe(false);
          expect(rule.foreground).toMatch(/^[0-9a-f]{6}$/);
        }
      }
      for (const [key, value] of Object.entries(built.colors)) {
        expect(value.startsWith("#"), `${flavor} colors[${key}]`).toBe(true);
      }
    }

    const definedThemes = new Map<string, unknown>();
    let activeTheme = "";
    const fakeMonaco = {
      editor: {
        defineTheme(name: string, data: unknown) {
          definedThemes.set(name, data);
        },
        setTheme(name: string) {
          activeTheme = name;
        },
      },
    } as unknown as LoadedMonaco;

    registerMonacoThemes(fakeMonaco);
    for (const name of expectedThemeNames) {
      expect(definedThemes.has(name)).toBe(true);
    }

    expect(resolveMonacoThemeName("dark")).toBe(TAKTEN_DARK_THEME);
    expect(resolveMonacoThemeName("dark", "macchiato")).toBe(TAKTEN_CATPPUCCIN_THEMES.macchiato);
    expect(resolveMonacoThemeName("dark", "frappe")).toBe(TAKTEN_CATPPUCCIN_THEMES.frappe);
    expect(resolveMonacoThemeName("light")).toBe(TAKTEN_LIGHT_THEME);

    syncMonacoTheme(fakeMonaco, "dark", "frappe");
    expect(activeTheme).toBe(TAKTEN_CATPPUCCIN_THEMES.frappe);
    syncMonacoTheme(fakeMonaco, "light");
    expect(activeTheme).toBe(TAKTEN_LIGHT_THEME);
  });

  test("WCAG 2.1 luminance contrast passes (>= 4.5:1) for Monaco syntax tokens and gutter line numbers", () => {
    for (const flavor of ["latte", "mocha", "macchiato", "frappe"] as const) {
      const built = buildCatppuccinMonacoTheme(flavor);
      const editorBg = built.colors["editor.background"]!;
      const gutterBg = built.colors["editorGutter.background"]!;
      const lineHighlightBg = built.colors["editor.lineHighlightBackground"]!;
      const selectionBg = built.colors["editor.selectionBackground"]!;

      const lineFg = built.colors["editorLineNumber.foreground"]!;
      const activeLineFg = built.colors["editorLineNumber.activeForeground"]!;
      const editorFg = built.colors["editor.foreground"]!;

      expect(
        contrastRatio(editorFg, editorBg),
        `${flavor} editor.foreground (${editorFg}) on editor.background (${editorBg})`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(lineFg, gutterBg),
        `${flavor} editorLineNumber.foreground (${lineFg}) on editorGutter.background (${gutterBg})`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(activeLineFg, gutterBg),
        `${flavor} editorLineNumber.activeForeground (${activeLineFg}) on editorGutter.background (${gutterBg})`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(activeLineFg, lineHighlightBg),
        `${flavor} editorLineNumber.activeForeground (${activeLineFg}) on lineHighlight (${lineHighlightBg})`,
      ).toBeGreaterThanOrEqual(4.5);

      for (const rule of built.rules) {
        if (!rule.foreground) continue;
        const fgHex = `#${rule.foreground}`;
        expect(
          contrastRatio(fgHex, editorBg),
          `${flavor} token ${rule.token} (${fgHex}) on editor.background (${editorBg})`,
        ).toBeGreaterThanOrEqual(4.5);
        if (flavor === "latte" || flavor === "mocha") {
          expect(
            contrastRatio(fgHex, lineHighlightBg),
            `${flavor} token ${rule.token} (${fgHex}) on lineHighlight (${lineHighlightBg})`,
          ).toBeGreaterThanOrEqual(4.5);
        }
        if (flavor === "latte") {
          expect(
            contrastRatio(fgHex, selectionBg),
            `${flavor} token ${rule.token} (${fgHex}) on selection (${selectionBg})`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });
});
