import type * as MonacoApi from "monaco-editor";

import { CATPPUCCIN, type ThemeFlavor } from "../../ui/catppuccin";
import type { DarkFlavor, Scheme } from "../../ui/theme";
import type { ServiceClient } from "../service";

export interface MonacoJsonDefaults {
  setDiagnosticsOptions(options: {
    readonly validate?: boolean;
    readonly allowComments?: boolean;
    readonly schemas?: ReadonlyArray<{
      readonly uri: string;
      readonly fileMatch?: readonly string[];
      readonly schema?: Record<string, unknown>;
    }>;
    readonly enableSchemaRequest?: boolean;
  }): void;
}

export type LoadedMonaco = typeof MonacoApi & {
  readonly jsonDefaults?: MonacoJsonDefaults;
};

const MONACO_BASE = "/code/monaco";
const MONACO_STYLE_ID = "takten-monaco-css";

let monacoPromise: Promise<LoadedMonaco> | null = null;
let schemasConfigured = false;
const registeredThemes = new WeakSet<LoadedMonaco>();

export const TAKTEN_DARK_THEME = "takten-dark";
export const TAKTEN_LIGHT_THEME = "takten-light";

export const TAKTEN_CATPPUCCIN_THEMES = {
  mocha: "takten-catppuccin-mocha",
  macchiato: "takten-catppuccin-macchiato",
  frappe: "takten-catppuccin-frappe",
  latte: "takten-catppuccin-latte",
} as const satisfies Record<ThemeFlavor, string>;

export type TaktenMonacoThemeName =
  | typeof TAKTEN_DARK_THEME
  | typeof TAKTEN_LIGHT_THEME
  | (typeof TAKTEN_CATPPUCCIN_THEMES)[ThemeFlavor];

const LINE_HIGHLIGHT_BY_FLAVOR: Readonly<Record<ThemeFlavor, string>> = {
  mocha: "#262739",
  macchiato: "#2c2f44",
  frappe: "#383d52",
  latte: "#e6e9ef",
};

const SELECTION_BY_FLAVOR: Readonly<Record<ThemeFlavor, string>> = {
  mocha: "#313953",
  macchiato: "#363e5c",
  frappe: "#404968",
  latte: "#dce6fa",
};

function stripHash(hex: string): string {
  return hex.startsWith("#") ? hex.slice(1) : hex;
}

interface MonacoSyntaxPalette {
  readonly comment: string;
  readonly mauve: string;
  readonly sky: string;
  readonly green: string;
  readonly blue: string;
  readonly pink: string;
  readonly peach: string;
  readonly yellow: string;
  readonly red: string;
  readonly text: string;
  readonly lineNumber: string;
  readonly activeLineNumber: string;
  readonly cursor: string;
}

/** AA-legible (>= 4.5:1 against Latte #eff1f5 & #e6e9ef) Catppuccin Latte syntax/gutter derivations. */
const LATTE_MONACO_PALETTE: MonacoSyntaxPalette = {
  comment: CATPPUCCIN.latte.subtext1,
  mauve: "#7c2ee0",
  sky: "#006c99",
  green: "#256e18",
  blue: "#1856d6",
  pink: "#a82d89",
  peach: "#a83f00",
  yellow: "#8a5508",
  red: "#c20e35",
  text: CATPPUCCIN.latte.text,
  lineNumber: CATPPUCCIN.latte.subtext1,
  activeLineNumber: "#4454d6",
  cursor: "#1856d6",
};

function monacoSyntaxPalette(flavor: ThemeFlavor): MonacoSyntaxPalette {
  if (flavor === "latte") return LATTE_MONACO_PALETTE;
  const c = CATPPUCCIN[flavor];
  return {
    comment: c.overlay2,
    mauve: c.mauve,
    sky: c.sky,
    green: c.green,
    blue: c.blue,
    pink: c.pink,
    peach: c.peach,
    yellow: c.yellow,
    red: c.red,
    text: c.text,
    lineNumber: c.overlay2,
    activeLineNumber: c.lavender,
    cursor: c.blue,
  };
}

/** Builds a complete Catppuccin Monaco theme (chrome colors with `#`, syntax rules without `#`). */
export function buildCatppuccinMonacoTheme(
  flavor: ThemeFlavor,
): MonacoApi.editor.IStandaloneThemeData {
  const c = CATPPUCCIN[flavor];
  const s = monacoSyntaxPalette(flavor);
  const isLatte = flavor === "latte";
  const selectionBg = SELECTION_BY_FLAVOR[flavor];
  const widgetBg = isLatte ? "#ffffff" : c.mantle;

  return {
    base: isLatte ? "vs" : "vs-dark",
    inherit: true,
    rules: [
      { token: "comment", foreground: stripHash(s.comment), fontStyle: "italic" },
      { token: "comment.doc", foreground: stripHash(s.comment), fontStyle: "italic" },
      { token: "keyword", foreground: stripHash(s.mauve) },
      { token: "keyword.flow", foreground: stripHash(s.mauve) },
      { token: "storage", foreground: stripHash(s.mauve) },
      { token: "metatag", foreground: stripHash(s.mauve) },
      { token: "annotation", foreground: stripHash(s.mauve) },
      { token: "operator", foreground: stripHash(s.sky) },
      { token: "delimiter.bracket", foreground: stripHash(s.sky) },
      { token: "delimiter.curly", foreground: stripHash(s.sky) },
      { token: "delimiter", foreground: stripHash(s.comment) },
      { token: "delimiter.comma", foreground: stripHash(s.comment) },
      { token: "string", foreground: stripHash(s.green) },
      { token: "string.value.json", foreground: stripHash(s.green) },
      { token: "attribute.value", foreground: stripHash(s.green) },
      { token: "string.key.json", foreground: stripHash(s.blue) },
      { token: "string.escape", foreground: stripHash(s.pink) },
      { token: "regexp", foreground: stripHash(s.pink) },
      { token: "number", foreground: stripHash(s.peach) },
      { token: "number.json", foreground: stripHash(s.peach) },
      { token: "constant.numeric", foreground: stripHash(s.peach) },
      { token: "keyword.json", foreground: stripHash(s.peach) },
      { token: "type", foreground: stripHash(s.yellow) },
      { token: "type.identifier", foreground: stripHash(s.yellow) },
      { token: "support.type", foreground: stripHash(s.yellow) },
      { token: "entity.name.type", foreground: stripHash(s.yellow) },
      { token: "attribute.name", foreground: stripHash(s.yellow) },
      { token: "function", foreground: stripHash(s.blue) },
      { token: "entity.name.function", foreground: stripHash(s.blue) },
      { token: "tag", foreground: stripHash(s.blue) },
      { token: "tag.html", foreground: stripHash(s.blue) },
      { token: "identifier", foreground: stripHash(s.text) },
      { token: "variable", foreground: stripHash(s.text) },
      { token: "variable.predefined", foreground: stripHash(s.red) },
      { token: "constant.language", foreground: stripHash(s.red) },
      { token: "invalid", foreground: stripHash(s.red), fontStyle: "underline" },
    ],
    colors: {
      "editor.background": c.base,
      "editor.foreground": s.text,
      "editorGutter.background": c.base,
      "editorLineNumber.foreground": s.lineNumber,
      "editorLineNumber.activeForeground": s.activeLineNumber,
      "editor.lineHighlightBackground": LINE_HIGHLIGHT_BY_FLAVOR[flavor],
      "editorCursor.foreground": s.cursor,
      "editor.selectionBackground": selectionBg,
      "editor.inactiveSelectionBackground": `${selectionBg}b3`,
      "editor.findMatchBackground": `${c.peach}${isLatte ? "38" : "4d"}`,
      "editor.findMatchHighlightBackground": `${c.sky}${isLatte ? "2b" : "38"}`,
      "editorIndentGuide.background1": c.surface0,
      "editorIndentGuide.activeBackground1": c.surface2,
      "editorBracketHighlight.foreground1": c.red,
      "editorBracketHighlight.foreground2": c.peach,
      "editorBracketHighlight.foreground3": c.yellow,
      "editorBracketHighlight.foreground4": c.green,
      "editorBracketHighlight.foreground5": c.sapphire,
      "editorBracketHighlight.foreground6": c.mauve,
      "editorWidget.background": widgetBg,
      "editorWidget.border": c.surface1,
      "editorSuggestWidget.background": widgetBg,
      "editorSuggestWidget.selectedBackground": isLatte ? selectionBg : c.surface0,
      "editorHoverWidget.background": widgetBg,
      "diffEditor.insertedTextBackground": `${c.green}${isLatte ? "24" : "2e"}`,
      "diffEditor.removedTextBackground": `${c.red}${isLatte ? "24" : "2e"}`,
      "scrollbarSlider.background": `${c.overlay1}4d`,
      "scrollbarSlider.hoverBackground": `${c.overlay1}80`,
    },
  };
}

const mochaTheme = buildCatppuccinMonacoTheme("mocha");
const macchiatoTheme = buildCatppuccinMonacoTheme("macchiato");
const frappeTheme = buildCatppuccinMonacoTheme("frappe");
const latteTheme = buildCatppuccinMonacoTheme("latte");

export const TAKTEN_MONACO_THEMES: Readonly<
  Record<TaktenMonacoThemeName, MonacoApi.editor.IStandaloneThemeData>
> = {
  [TAKTEN_DARK_THEME]: mochaTheme,
  [TAKTEN_LIGHT_THEME]: latteTheme,
  [TAKTEN_CATPPUCCIN_THEMES.mocha]: mochaTheme,
  [TAKTEN_CATPPUCCIN_THEMES.macchiato]: macchiatoTheme,
  [TAKTEN_CATPPUCCIN_THEMES.frappe]: frappeTheme,
  [TAKTEN_CATPPUCCIN_THEMES.latte]: latteTheme,
};

export function registerMonacoThemes(monaco: LoadedMonaco): void {
  if (registeredThemes.has(monaco)) return;
  registeredThemes.add(monaco);
  for (const [name, theme] of Object.entries(TAKTEN_MONACO_THEMES)) {
    monaco.editor.defineTheme(name, theme);
  }
}

const MESSAGES_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: {
    type: "string",
    description: "Localized ICU message template string",
  },
};

function ensureMonacoStylesheet(): void {
  if (typeof document === "undefined") return;
  if (document.getElementById(MONACO_STYLE_ID)) return;
  const link = document.createElement("link");
  link.id = MONACO_STYLE_ID;
  link.rel = "stylesheet";
  link.href = `${MONACO_BASE}/monaco.css`;
  document.head.appendChild(link);
}

function configureMonacoEnvironment(): void {
  const g = globalThis as {
    MonacoEnvironment?: {
      getWorker?: (workerId: string, label: string) => Worker;
      getWorkerUrl?: (workerId: string, label: string) => string;
    };
  };
  g.MonacoEnvironment = {
    getWorker(_workerId: string, label: string): Worker {
      // Strictly NO ts.worker and NO blob: bootstrap wrapper; instantiate same-origin workers directly.
      const workerUrl =
        label === "json" ? `${MONACO_BASE}/json.worker.js` : `${MONACO_BASE}/editor.worker.js`;
      return new Worker(workerUrl, { name: label });
    },
    getWorkerUrl(_workerId: string, label: string): string {
      if (label === "json") return `${MONACO_BASE}/json.worker.js`;
      return `${MONACO_BASE}/editor.worker.js`;
    },
  };
}

function registerCustomLanguages(monaco: LoadedMonaco): void {
  // Bind `.scene`, `.prefab`, and `.messages` to Monaco's `json` language so they get full
  // JSON syntax highlighting, folding, formatting, and Schema validation.
  monaco.languages.register({
    id: "json",
    extensions: [".json", ".jsonc", ".scene", ".prefab", ".messages"],
    aliases: ["JSON", "json"],
    mimetypes: ["application/json"],
  });

  // Zero-worker lightweight Monarch tokenizer for RFC 4180 CSV tables (column-colored tokens).
  monaco.languages.register({
    id: "csv",
    extensions: [".csv"],
    aliases: ["CSV", "csv"],
  });
  monaco.languages.setMonarchTokensProvider("csv", {
    defaultToken: "",
    tokenizer: {
      root: [
        [/"([^"]|"")*"/, "string"],
        [/,/, "delimiter"],
        [/\b-?\d+(?:\.\d+)?\b/, "number"],
        [/\b(?:true|false)\b/i, "keyword"],
        [/[^,"]+/, "identifier"],
      ],
    },
  });
}

/**
 * Lazily loads `/code/monaco/monaco.js` and its stylesheet on first entry into the Code Workspace.
 * Guaranteed 0 KB transferred and 0 workers spawned while the user stays in the Scene viewport.
 */
export function loadMonaco(): Promise<LoadedMonaco> {
  if (monacoPromise) return monacoPromise;
  monacoPromise = (async () => {
    configureMonacoEnvironment();
    ensureMonacoStylesheet();
    const moduleUrl = `${MONACO_BASE}/monaco.js`;
    const loaded = (await import(/* @vite-ignore */ moduleUrl)) as LoadedMonaco;
    registerCustomLanguages(loaded);
    registerMonacoThemes(loaded);
    return loaded;
  })();
  monacoPromise.catch(() => {
    monacoPromise = null;
  });
  return monacoPromise;
}

async function tryReadSchema(
  service: ServiceClient,
  file: string,
): Promise<Record<string, unknown> | null> {
  try {
    const res = (await service.post("/_editor/code/read", { file })) as {
      readonly text?: string;
    };
    if (typeof res.text !== "string") return null;
    const parsed = JSON.parse(res.text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Loads `.takten/scene.schema.json` and `.takten/prefab.schema.json` (plus built-in `.messages` schema)
 * and registers them with Monaco's lightweight JSON language defaults.
 */
export async function configureContentJsonSchemas(
  monaco: LoadedMonaco,
  service: ServiceClient,
): Promise<void> {
  if (schemasConfigured || !monaco.jsonDefaults) return;
  schemasConfigured = true;
  const [sceneSchema, prefabSchema] = await Promise.all([
    tryReadSchema(service, ".takten/scene.schema.json"),
    tryReadSchema(service, ".takten/prefab.schema.json"),
  ]);
  const schemas: Array<{
    readonly uri: string;
    readonly fileMatch: readonly string[];
    readonly schema: Record<string, unknown>;
  }> = [
    {
      uri: "inmemory://takten/messages.schema.json",
      fileMatch: ["*.messages"],
      schema: MESSAGES_JSON_SCHEMA,
    },
  ];
  if (sceneSchema) {
    schemas.push({
      uri: "inmemory://takten/scene.schema.json",
      fileMatch: ["*.scene"],
      schema: sceneSchema,
    });
  }
  if (prefabSchema) {
    schemas.push({
      uri: "inmemory://takten/prefab.schema.json",
      fileMatch: ["*.prefab"],
      schema: prefabSchema,
    });
  }
  monaco.jsonDefaults.setDiagnosticsOptions({
    validate: true,
    allowComments: true,
    enableSchemaRequest: false,
    schemas,
  });
}

function darkMonacoThemeFor(darkFlavor: DarkFlavor): TaktenMonacoThemeName {
  return darkFlavor === "mocha" ? TAKTEN_DARK_THEME : TAKTEN_CATPPUCCIN_THEMES[darkFlavor];
}

export function resolveMonacoThemeName(
  scheme: Scheme,
  darkFlavor: DarkFlavor = "mocha",
): TaktenMonacoThemeName {
  if (scheme === "dark") return darkMonacoThemeFor(darkFlavor);
  if (scheme === "light") return TAKTEN_LIGHT_THEME;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches
      ? darkMonacoThemeFor(darkFlavor)
      : TAKTEN_LIGHT_THEME;
  }
  return TAKTEN_LIGHT_THEME;
}

export function syncMonacoTheme(
  monaco: LoadedMonaco,
  scheme: Scheme,
  darkFlavor: DarkFlavor = "mocha",
): void {
  registerMonacoThemes(monaco);
  monaco.editor.setTheme(resolveMonacoThemeName(scheme, darkFlavor));
}
