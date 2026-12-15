import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { resolveFileIcon, type PaletteTone } from "./fileIconModel";
import type * as IconModule from "./icon";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "./testBundle";
import type * as UiModule from "./index";
import type { palette as PaletteTokens } from "./tokens.stylex";

setDefaultTimeout(30_000);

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

function resolveCssVarValue(css: string, varRef: string): string | null {
  const match = varRef.match(/var\((--[\w-]+)\)/);
  if (!match) return varRef;
  const name = match[1]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const def = css.match(new RegExp(`${name}:([^;}]+)`));
  return def ? def[1]! : null;
}

describe("resolveFileIcon", () => {
  test("Tier 0: resolves semantic directories for closed and open states", () => {
    const cases: readonly (readonly [string, PaletteTone])[] = [
      ["scenes", "teal"],
      ["prefabs", "mauve"],
      ["src", "green"],
      ["client", "sky"],
      ["server", "sapphire"],
      ["shared", "lavender"],
      ["common", "lavender"],
      ["game", "teal"],
      ["gameplay", "teal"],
      ["api", "blue"],
      ["rpc", "blue"],
      ["scripts", "peach"],
      ["tools", "peach"],
      ["public", "pink"],
      ["assets", "pink"],
      ["images", "pink"],
      ["sprites", "pink"],
      ["textures", "pink"],
      ["audio", "maroon"],
      ["sound", "maroon"],
      ["sounds", "maroon"],
      ["music", "maroon"],
      ["sfx", "maroon"],
      ["fonts", "flamingo"],
      ["tables", "yellow"],
      ["data", "yellow"],
      ["locales", "sky"],
      ["i18n", "sky"],
      ["messages", "sky"],
      ["tests", "green"],
      ["test", "green"],
      ["__tests__", "green"],
      ["checks", "green"],
      ["types", "blue"],
      ["@types", "blue"],
      ["docs", "sky"],
      ["doc", "sky"],
      [".takten", "lavender"],
      ["scenes/boss", "muted"],
      ["", "muted"],
    ];

    for (const [dirPath, tone] of cases) {
      expect(resolveFileIcon(dirPath, { isDir: true })).toEqual({
        glyph: "folderClosed",
        tone,
      });
      expect(resolveFileIcon(dirPath, { isDir: true, open: false })).toEqual({
        glyph: "folderClosed",
        tone,
      });
      expect(resolveFileIcon(dirPath, { isDir: true, open: true })).toEqual({
        glyph: "folderOpen",
        tone,
      });
    }
  });

  test("Tier 1: resolves exact basenames and config patterns before suffixes or extensions", () => {
    const cases: readonly (readonly [string, string, PaletteTone])[] = [
      ["takten.json", "taktenConfig", "teal"],
      ["nested/takten.lock", "lock", "yellow"],
      ["bun.lock", "lock", "yellow"],
      ["bun.lockb", "lock", "yellow"],
      ["package-lock.json", "lock", "yellow"],
      ["pnpm-lock.yaml", "lock", "yellow"],
      ["yarn.lock", "lock", "yellow"],
      ["package.json", "package", "red"],
      ["tsconfig.json", "tsConfig", "blue"],
      ["tsconfig.games.json", "tsConfig", "blue"],
      [".gitignore", "git", "peach"],
      [".gitattributes", "git", "peach"],
      [".gitmodules", "git", "peach"],
      [".env", "env", "yellow"],
      [".env.production", "env", "yellow"],
      ["Dockerfile", "docker", "sapphire"],
      ["Dockerfile.worker", "docker", "sapphire"],
      ["docker-compose.yml", "docker", "sapphire"],
      ["docker-compose.yaml", "docker", "sapphire"],
      ["compose.yml", "docker", "sapphire"],
      ["compose.yaml", "docker", "sapphire"],
    ];

    for (const [filePath, glyph, tone] of cases) {
      expect(resolveFileIcon(filePath)).toEqual({ glyph, tone } as never);
    }
  });

  test("Tier 2: gives compound suffixes precedence over simple extensions", () => {
    const cases: readonly (readonly [string, string, PaletteTone])[] = [
      ["maps/world.tilemap.json", "tilemap", "green"],
      ["tiles/dungeon.tileset.json", "tileset", "teal"],
      ["vfx/spark.particle.json", "particle", "peach"],
      ["anims/run.clip.json", "animation", "pink"],
      ["anims/idle.anim.json", "animation", "pink"],
      ["anims/player.machine.json", "stateMachine", "mauve"],
      ["skins/hero.skin.json", "skin", "flamingo"],
      ["skins/pack.skinset.json", "skin", "flamingo"],
      ["paths/patrol.path.json", "path", "sky"],
      ["gen/town.wfc.json", "wfc", "lavender"],
      ["fx/ease.curve.json", "curve", "sapphire"],
      ["fx/sunset.gradient.json", "gradient", "pink"],
      ["shaders/water.shader.json", "shader", "mauve"],
      ["shapes/hitbox.shape.json", "shape", "yellow"],
      ["meshes/rock.mesh.json", "mesh", "lavender"],
      ["ai/guard.tree.json", "behaviorTree", "rosewater"],
      ["sprites/ui.atlas.json", "atlas", "peach"],
      [".takten/scene.schema.json", "schema", "yellow"],
      [".takten/tables.data.ts", "table", "teal"],
      ["src/env.d.ts", "tsDecl", "sapphire"],
      ["src/mod.d.mts", "tsDecl", "sapphire"],
      ["src/mod.d.cts", "tsDecl", "sapphire"],
      ["src/fileIcon.test.ts", "test", "green"],
      ["src/App.test.tsx", "test", "green"],
      ["src/core.spec.ts", "test", "green"],
      ["src/Button.spec.tsx", "test", "green"],
      ["src/tokens.stylex.ts", "css", "pink"],
    ];

    for (const [filePath, glyph, tone] of cases) {
      expect(resolveFileIcon(filePath)).toEqual({ glyph, tone } as never);
    }
  });

  test("Tier 3: resolves single extensions and falls back to generic file", () => {
    const cases: readonly (readonly [string, string, PaletteTone])[] = [
      ["scenes/main.scene", "scene", "teal"],
      ["prefabs/player.prefab", "prefab", "mauve"],
      ["tables/items.table", "table", "green"],
      ["tables/items.csv", "table", "green"],
      ["tables/items.tsv", "table", "green"],
      ["locales/en.messages", "i18n", "sky"],
      ["sprites/chars.atlas", "atlas", "peach"],
      ["sprites/hero.sprite", "sprite", "peach"],
      ["anims/walk.anim", "animation", "pink"],
      ["src/main.ts", "ts", "blue"],
      ["src/main.mts", "ts", "blue"],
      ["src/main.cts", "ts", "blue"],
      ["src/App.tsx", "tsx", "sapphire"],
      ["scripts/build.js", "js", "yellow"],
      ["scripts/build.mjs", "js", "yellow"],
      ["scripts/build.cjs", "js", "yellow"],
      ["scripts/View.jsx", "jsx", "sky"],
      ["config/data.json", "json", "yellow"],
      ["config/data.jsonc", "json", "yellow"],
      ["config/data.json5", "json", "yellow"],
      ["README.md", "markdown", "sky"],
      ["docs/guide.mdx", "markdown", "sky"],
      ["docs/guide.markdown", "markdown", "sky"],
      ["styles/app.css", "css", "blue"],
      ["styles/app.scss", "css", "blue"],
      ["index.html", "html", "peach"],
      ["page.htm", "html", "peach"],
      ["shaders/bloom.wgsl", "shader", "mauve"],
      ["shaders/bloom.glsl", "shader", "mauve"],
      ["shaders/pass.vert", "shader", "mauve"],
      ["shaders/pass.frag", "shader", "mauve"],
      ["shaders/sim.comp", "shader", "mauve"],
      ["db/init.sql", "sql", "sapphire"],
      ["config/app.toml", "config", "flamingo"],
      ["config/app.yaml", "config", "flamingo"],
      ["config/app.yml", "config", "flamingo"],
      ["config/app.ini", "config", "flamingo"],
      ["assets/hero.png", "image", "pink"],
      ["assets/hero.webp", "image", "pink"],
      ["assets/hero.jpg", "image", "pink"],
      ["assets/hero.jpeg", "image", "pink"],
      ["assets/hero.gif", "image", "pink"],
      ["assets/hero.avif", "image", "pink"],
      ["assets/hero.bmp", "image", "pink"],
      ["assets/favicon.ico", "image", "pink"],
      ["assets/logo.svg", "svg", "peach"],
      ["audio/bgm.ogg", "audio", "maroon"],
      ["audio/bgm.mp3", "audio", "maroon"],
      ["audio/hit.wav", "audio", "maroon"],
      ["audio/voice.m4a", "audio", "maroon"],
      ["audio/voice.aac", "audio", "maroon"],
      ["audio/music.flac", "audio", "maroon"],
      ["fonts/ui.ttf", "font", "flamingo"],
      ["fonts/ui.otf", "font", "flamingo"],
      ["fonts/ui.woff", "font", "flamingo"],
      ["fonts/ui.woff2", "font", "flamingo"],
      ["fonts/pixel.fnt", "font", "flamingo"],
      ["bin/physics.wasm", "wasm", "lavender"],
      ["scripts/dev.sh", "shell", "green"],
      ["scripts/dev.bash", "shell", "green"],
      ["scripts/dev.zsh", "shell", "green"],
      ["notes.txt", "text", "muted"],
      ["logs/run.log", "text", "muted"],
      ["docs/unknown.xyz", "file", "muted"],
      ["LICENSE", "file", "muted"],
    ];

    for (const [filePath, glyph, tone] of cases) {
      expect(resolveFileIcon(filePath)).toEqual({ glyph, tone } as never);
    }
  });

  test("normalizes Windows backslashes, trailing slashes, and mixed casing", () => {
    expect(resolveFileIcon("C:\\Project\\SCENES\\", { isDir: true, open: true })).toEqual({
      glyph: "folderOpen",
      tone: "teal",
    });
    expect(resolveFileIcon("Assets\\Maps\\OVERWORLD.TILEMAP.JSON")).toEqual({
      glyph: "tilemap",
      tone: "green",
    });
    expect(resolveFileIcon("SRC\\UI\\Button.TEST.TSX")).toEqual({
      glyph: "test",
      tone: "green",
    });
    expect(resolveFileIcon("CONFIG\\TSCONFIG.BUILD.JSON")).toEqual({
      glyph: "tsConfig",
      tone: "blue",
    });
  });

  test("ignores Object.prototype property names such as constructor and __proto__", () => {
    expect(resolveFileIcon("constructor", { isDir: true })).toEqual({
      glyph: "folderClosed",
      tone: "muted",
    });
    expect(resolveFileIcon("constructor", { isDir: true, open: true })).toEqual({
      glyph: "folderOpen",
      tone: "muted",
    });
    expect(resolveFileIcon("src/constructor")).toEqual({ glyph: "file", tone: "muted" });
    expect(resolveFileIcon("__proto__")).toEqual({ glyph: "file", tone: "muted" });
    expect(resolveFileIcon("toString", { isDir: true })).toEqual({
      glyph: "folderClosed",
      tone: "muted",
    });
    expect(resolveFileIcon("valueOf")).toEqual({ glyph: "file", tone: "muted" });
    expect(resolveFileIcon("file.constructor")).toEqual({ glyph: "file", tone: "muted" });
  });
});

describe("<FileIcon> StyleX rendering", () => {
  test(
    "renders StyleX palette.* classes without inline color style and supports fallbackIcon",
    async () => {
      const uiDir = import.meta.dir;
      const { mods, css } = await compileEditorTestModule<{
        readonly ui: typeof UiModule;
        readonly icon: typeof IconModule;
        readonly palette: typeof PaletteTokens;
      }>({
        resolveFrom: uiDir,
        code: `
export * as ui from ${JSON.stringify(join(uiDir, "index.ts"))};
export * as icon from ${JSON.stringify(join(uiDir, "icon.tsx"))};
export { palette } from ${JSON.stringify(join(uiDir, "tokens.stylex.ts"))};
`,
      });

      const { FileIcon } = mods.ui;
      const { PATHS } = mods.icon;
      const samples: readonly (readonly [string, boolean | undefined, PaletteTone])[] = [
        ["api", true, "blue"],
        ["shared", true, "lavender"],
        ["src/env.d.ts", undefined, "sapphire"],
        ["src/App.jsx", undefined, "sky"],
        ["scenes/main.scene", undefined, "teal"],
        ["src", true, "green"],
        ["config/data.json", undefined, "yellow"],
        ["vfx/spark.particle.json", undefined, "peach"],
        ["package.json", undefined, "red"],
        ["audio/hit.wav", undefined, "maroon"],
        ["assets/hero.png", undefined, "pink"],
        ["prefabs/player.prefab", undefined, "mauve"],
        ["fonts/ui.ttf", undefined, "flamingo"],
        ["ai/guard.tree.json", undefined, "rosewater"],
        ["unknown.bin", undefined, "muted"],
      ];

      for (const [samplePath, isDir, expectedTone] of samples) {
        const html = renderToStaticMarkup(
          createElement(FileIcon, {
            path: samplePath,
            ...(isDir !== undefined ? { isDir } : {}),
            size: 14,
          }),
        );
        expect(html).toContain(`data-file-tone="${expectedTone}"`);
        expect(html).not.toMatch(/style="[^"]*color\s*:/i);

        const classMatch = html.match(/class="([^"]+)"/);
        expect(classMatch).not.toBeNull();
        const rules = cssRulesForClasses(css, classMatch![1]!);
        const paletteVar = mods.palette[expectedTone];
        expect(rules).toContain(`color:${paletteVar}`);
        expect(resolveCssVarValue(css, paletteVar)).not.toBeNull();
      }

      const fallbackHtml = renderToStaticMarkup(
        createElement(FileIcon, {
          path: "custom/level.unknown",
          fallbackIcon: "components",
          size: 14,
        }),
      );
      expect(fallbackHtml).toContain('data-file-icon="file"');
      expect(fallbackHtml).toContain(`d="${PATHS.components}"`);

      const knownHtml = renderToStaticMarkup(
        createElement(FileIcon, {
          path: "src/main.ts",
          fallbackIcon: "components",
          size: 14,
        }),
      );
      expect(knownHtml).toContain('data-file-icon="ts"');
      expect(knownHtml).not.toContain(`d="${PATHS.components}"`);

      for (const [protoPath, isDir, expectedGlyph] of [
        ["constructor", true, "folderClosed"],
        ["src/constructor", false, "file"],
        ["__proto__", false, "file"],
      ] as const) {
        const protoHtml = renderToStaticMarkup(
          createElement(FileIcon, { path: protoPath, isDir, size: 14 }),
        );
        expect(protoHtml).toContain(`data-file-icon="${expectedGlyph}"`);
        expect(protoHtml).toContain('data-file-tone="muted"');
        expect(protoHtml).toMatch(/<path d="M[^"]+"/);
      }
    },
    EDITOR_TEST_BUILD_TIMEOUT_MS,
  );
});
