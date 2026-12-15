export type PaletteTone =
  | "blue"
  | "lavender"
  | "sapphire"
  | "sky"
  | "teal"
  | "green"
  | "yellow"
  | "peach"
  | "red"
  | "maroon"
  | "pink"
  | "mauve"
  | "flamingo"
  | "rosewater"
  | "muted";

export type FileIconGlyph =
  | "folderClosed"
  | "folderOpen"
  | "taktenConfig"
  | "scene"
  | "prefab"
  | "table"
  | "i18n"
  | "tilemap"
  | "tileset"
  | "particle"
  | "animation"
  | "stateMachine"
  | "skin"
  | "path"
  | "wfc"
  | "curve"
  | "gradient"
  | "shader"
  | "shape"
  | "mesh"
  | "behaviorTree"
  | "atlas"
  | "sprite"
  | "ts"
  | "tsx"
  | "js"
  | "jsx"
  | "tsDecl"
  | "tsConfig"
  | "test"
  | "json"
  | "schema"
  | "markdown"
  | "css"
  | "html"
  | "config"
  | "env"
  | "sql"
  | "wasm"
  | "shell"
  | "git"
  | "package"
  | "lock"
  | "docker"
  | "image"
  | "svg"
  | "audio"
  | "font"
  | "text"
  | "file";

export interface FileIconSpec {
  readonly glyph: FileIconGlyph;
  readonly tone: PaletteTone;
}

const DIR_TONES = new Map<string, PaletteTone>(
  Object.entries({
    scenes: "teal",
    prefabs: "mauve",
    src: "green",
    client: "sky",
    server: "sapphire",
    shared: "lavender",
    common: "lavender",
    game: "teal",
    gameplay: "teal",
    api: "blue",
    rpc: "blue",
    scripts: "peach",
    tools: "peach",
    public: "pink",
    assets: "pink",
    images: "pink",
    sprites: "pink",
    textures: "pink",
    audio: "maroon",
    sound: "maroon",
    sounds: "maroon",
    music: "maroon",
    sfx: "maroon",
    fonts: "flamingo",
    tables: "yellow",
    data: "yellow",
    locales: "sky",
    i18n: "sky",
    messages: "sky",
    tests: "green",
    test: "green",
    __tests__: "green",
    checks: "green",
    types: "blue",
    "@types": "blue",
    docs: "sky",
    doc: "sky",
    ".takten": "lavender",
  }),
);

const EXACT_BASENAMES = new Map<string, FileIconSpec>(
  Object.entries({
    "takten.json": { glyph: "taktenConfig", tone: "teal" },
    "takten.lock": { glyph: "lock", tone: "yellow" },
    "bun.lock": { glyph: "lock", tone: "yellow" },
    "bun.lockb": { glyph: "lock", tone: "yellow" },
    "package-lock.json": { glyph: "lock", tone: "yellow" },
    "pnpm-lock.yaml": { glyph: "lock", tone: "yellow" },
    "yarn.lock": { glyph: "lock", tone: "yellow" },
    "package.json": { glyph: "package", tone: "red" },
    "tsconfig.json": { glyph: "tsConfig", tone: "blue" },
    ".gitignore": { glyph: "git", tone: "peach" },
    ".gitattributes": { glyph: "git", tone: "peach" },
    ".gitmodules": { glyph: "git", tone: "peach" },
    ".env": { glyph: "env", tone: "yellow" },
    dockerfile: { glyph: "docker", tone: "sapphire" },
    "docker-compose.yml": { glyph: "docker", tone: "sapphire" },
    "docker-compose.yaml": { glyph: "docker", tone: "sapphire" },
    "compose.yml": { glyph: "docker", tone: "sapphire" },
    "compose.yaml": { glyph: "docker", tone: "sapphire" },
  }),
);

const TSCONFIG_RE = /^tsconfig\..+\.json$/;
const ENV_PREFIX = ".env.";
const DOCKERFILE_PREFIX = "dockerfile.";

const RAW_COMPOUND_SUFFIXES: readonly (readonly [string, FileIconSpec])[] = [
  [".tilemap.json", { glyph: "tilemap", tone: "green" }],
  [".tileset.json", { glyph: "tileset", tone: "teal" }],
  [".particle.json", { glyph: "particle", tone: "peach" }],
  [".clip.json", { glyph: "animation", tone: "pink" }],
  [".anim.json", { glyph: "animation", tone: "pink" }],
  [".machine.json", { glyph: "stateMachine", tone: "mauve" }],
  [".skin.json", { glyph: "skin", tone: "flamingo" }],
  [".skinset.json", { glyph: "skin", tone: "flamingo" }],
  [".path.json", { glyph: "path", tone: "sky" }],
  [".wfc.json", { glyph: "wfc", tone: "lavender" }],
  [".curve.json", { glyph: "curve", tone: "sapphire" }],
  [".gradient.json", { glyph: "gradient", tone: "pink" }],
  [".shader.json", { glyph: "shader", tone: "mauve" }],
  [".shape.json", { glyph: "shape", tone: "yellow" }],
  [".mesh.json", { glyph: "mesh", tone: "lavender" }],
  [".tree.json", { glyph: "behaviorTree", tone: "rosewater" }],
  [".atlas.json", { glyph: "atlas", tone: "peach" }],
  [".schema.json", { glyph: "schema", tone: "yellow" }],
  [".data.ts", { glyph: "table", tone: "teal" }],
  [".d.ts", { glyph: "tsDecl", tone: "sapphire" }],
  [".d.mts", { glyph: "tsDecl", tone: "sapphire" }],
  [".d.cts", { glyph: "tsDecl", tone: "sapphire" }],
  [".test.ts", { glyph: "test", tone: "green" }],
  [".test.tsx", { glyph: "test", tone: "green" }],
  [".spec.ts", { glyph: "test", tone: "green" }],
  [".spec.tsx", { glyph: "test", tone: "green" }],
  [".stylex.ts", { glyph: "css", tone: "pink" }],
];

const COMPOUND_SUFFIXES: readonly (readonly [string, FileIconSpec])[] = [
  ...RAW_COMPOUND_SUFFIXES,
].sort(([a], [b]) => b.length - a.length);

const SINGLE_EXTENSIONS = new Map<string, FileIconSpec>(
  Object.entries({
    ".scene": { glyph: "scene", tone: "teal" },
    ".prefab": { glyph: "prefab", tone: "mauve" },
    ".table": { glyph: "table", tone: "green" },
    ".csv": { glyph: "table", tone: "green" },
    ".tsv": { glyph: "table", tone: "green" },
    ".messages": { glyph: "i18n", tone: "sky" },
    ".atlas": { glyph: "atlas", tone: "peach" },
    ".sprite": { glyph: "sprite", tone: "peach" },
    ".anim": { glyph: "animation", tone: "pink" },
    ".ts": { glyph: "ts", tone: "blue" },
    ".mts": { glyph: "ts", tone: "blue" },
    ".cts": { glyph: "ts", tone: "blue" },
    ".tsx": { glyph: "tsx", tone: "sapphire" },
    ".js": { glyph: "js", tone: "yellow" },
    ".mjs": { glyph: "js", tone: "yellow" },
    ".cjs": { glyph: "js", tone: "yellow" },
    ".jsx": { glyph: "jsx", tone: "sky" },
    ".json": { glyph: "json", tone: "yellow" },
    ".jsonc": { glyph: "json", tone: "yellow" },
    ".json5": { glyph: "json", tone: "yellow" },
    ".md": { glyph: "markdown", tone: "sky" },
    ".mdx": { glyph: "markdown", tone: "sky" },
    ".markdown": { glyph: "markdown", tone: "sky" },
    ".css": { glyph: "css", tone: "blue" },
    ".scss": { glyph: "css", tone: "blue" },
    ".html": { glyph: "html", tone: "peach" },
    ".htm": { glyph: "html", tone: "peach" },
    ".wgsl": { glyph: "shader", tone: "mauve" },
    ".glsl": { glyph: "shader", tone: "mauve" },
    ".vert": { glyph: "shader", tone: "mauve" },
    ".frag": { glyph: "shader", tone: "mauve" },
    ".comp": { glyph: "shader", tone: "mauve" },
    ".sql": { glyph: "sql", tone: "sapphire" },
    ".toml": { glyph: "config", tone: "flamingo" },
    ".yaml": { glyph: "config", tone: "flamingo" },
    ".yml": { glyph: "config", tone: "flamingo" },
    ".ini": { glyph: "config", tone: "flamingo" },
    ".png": { glyph: "image", tone: "pink" },
    ".webp": { glyph: "image", tone: "pink" },
    ".jpg": { glyph: "image", tone: "pink" },
    ".jpeg": { glyph: "image", tone: "pink" },
    ".gif": { glyph: "image", tone: "pink" },
    ".avif": { glyph: "image", tone: "pink" },
    ".bmp": { glyph: "image", tone: "pink" },
    ".ico": { glyph: "image", tone: "pink" },
    ".svg": { glyph: "svg", tone: "peach" },
    ".ogg": { glyph: "audio", tone: "maroon" },
    ".mp3": { glyph: "audio", tone: "maroon" },
    ".wav": { glyph: "audio", tone: "maroon" },
    ".m4a": { glyph: "audio", tone: "maroon" },
    ".aac": { glyph: "audio", tone: "maroon" },
    ".flac": { glyph: "audio", tone: "maroon" },
    ".ttf": { glyph: "font", tone: "flamingo" },
    ".otf": { glyph: "font", tone: "flamingo" },
    ".woff": { glyph: "font", tone: "flamingo" },
    ".woff2": { glyph: "font", tone: "flamingo" },
    ".fnt": { glyph: "font", tone: "flamingo" },
    ".wasm": { glyph: "wasm", tone: "lavender" },
    ".sh": { glyph: "shell", tone: "green" },
    ".bash": { glyph: "shell", tone: "green" },
    ".zsh": { glyph: "shell", tone: "green" },
    ".txt": { glyph: "text", tone: "muted" },
    ".log": { glyph: "text", tone: "muted" },
  }),
);

const FALLBACK_SPEC: FileIconSpec = { glyph: "file", tone: "muted" };

function baseNameLower(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const slash = normalized.lastIndexOf("/");
  return (slash >= 0 ? normalized.slice(slash + 1) : normalized).toLowerCase();
}

/** Resolves a file or folder path into its semantic glyph and Catppuccin palette tone. */
export function resolveFileIcon(
  path: string,
  options?: { readonly isDir?: boolean; readonly open?: boolean },
): FileIconSpec {
  const base = baseNameLower(path);

  // Tier 0: Semantic directories
  if (options?.isDir === true) {
    return {
      glyph: options.open ? "folderOpen" : "folderClosed",
      tone: DIR_TONES.get(base) ?? "muted",
    };
  }

  // Tier 1: Exact basename matches
  const exact = EXACT_BASENAMES.get(base);
  if (exact) return exact;
  if (TSCONFIG_RE.test(base)) return { glyph: "tsConfig", tone: "blue" };
  if (base.startsWith(ENV_PREFIX) && base.length > ENV_PREFIX.length) {
    return { glyph: "env", tone: "yellow" };
  }
  if (base.startsWith(DOCKERFILE_PREFIX) && base.length > DOCKERFILE_PREFIX.length) {
    return { glyph: "docker", tone: "sapphire" };
  }

  // Tier 2: Multi-segment compound suffixes (longest-first)
  for (const [suffix, spec] of COMPOUND_SUFFIXES) {
    if (base.endsWith(suffix)) return spec;
  }

  // Tier 3: Single extensions
  const dot = base.lastIndexOf(".");
  if (dot > 0) {
    const extSpec = SINGLE_EXTENSIONS.get(base.slice(dot));
    if (extSpec) return extSpec;
  }

  return FALLBACK_SPEC;
}
