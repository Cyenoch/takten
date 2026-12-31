import { existsSync, statSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { basename, dirname, join, posix, resolve } from "node:path";

const TEMPLATES_DIR = resolve(import.meta.dir, "../templates");

export function readGameUiGuide(): Promise<string> {
  return Bun.file(join(TEMPLATES_DIR, "game-ui.md")).text();
}

export const TEMPLATES = ["blank", "action-2d", "fullstack-rpc"] as const;

export type TemplateId = (typeof TEMPLATES)[number];

export const DEFAULT_TEMPLATE: TemplateId = "blank";

export interface ProjectTemplate {
  readonly id: TemplateId;
  readonly title: {
    readonly en: string;
    readonly zh: string;
  };
  readonly description: {
    readonly en: string;
    readonly zh: string;
  };
  readonly capabilities: readonly string[];
}

export const PROJECT_TEMPLATES: readonly ProjectTemplate[] = [
  {
    id: "blank",
    title: {
      en: "Blank 2D",
      zh: "空白 2D 项目",
    },
    description: {
      en: "Minimal ECS project with a single player sprite, input actions, and scene setup.",
      zh: "最小 ECS 项目：包含单玩家精灵、输入动作与场景基础结构。",
    },
    capabilities: ["ecs", "sprite", "input", "scene"],
  },
  {
    id: "action-2d",
    title: {
      en: "Top-Down Action 2D",
      zh: "俯视 2D 动作示例",
    },
    description: {
      en: "Deterministic top-down 2D loop with tilemap walls, Box2D StaticGround2D + moveAndSlide, collectibles, and HUD.",
      zh: "确定性俯视 2D 动作闭环：包含瓦片地图墙体、Box2D 静态地形与角色滑行碰撞、收集物与简洁 HUD。",
    },
    capabilities: ["ecs", "tilemap", "physics2d-box2d", "sprite", "input", "ui", "camera"],
  },
  {
    id: "fullstack-rpc",
    title: {
      en: "Fullstack RPC",
      zh: "全栈前后端 RPC 示例",
    },
    description: {
      en: "Shared Effect 4.2 HttpApi contract + Schema.TaggedError with a Bun server and cross-platform @takten/api-client.",
      zh: "共享 Effect 4.2 HttpApi 契约与 Schema.TaggedError，搭配 Bun 服务端与三端 @takten/api-client。",
    },
    capabilities: ["ecs", "sprite", "http-api", "api-client", "server"],
  },
];

export function isTemplateId(value: string): value is TemplateId {
  return (TEMPLATES as readonly string[]).includes(value);
}

export interface CreateProjectOptions {
  /** Overrides the `name` written into `takten.json` (defaults to the folder basename). */
  readonly name?: string;
}

export interface ProjectTemplateFile {
  readonly relativePath: string;
  readonly content: Uint8Array;
}

const encodeUtf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

async function collectTemplateDirFiles(
  absDir: string,
  relPrefix: string,
  out: ProjectTemplateFile[],
): Promise<void> {
  const entries = (await readdir(absDir, { withFileTypes: true })).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    const absChild = join(absDir, entry.name);
    const relChild = relPrefix.length === 0 ? entry.name : posix.join(relPrefix, entry.name);
    if (entry.isDirectory()) {
      await collectTemplateDirFiles(absChild, relChild, out);
      continue;
    }
    if (entry.isFile()) {
      // Hide source files, package manifests and lockfiles from workspace tooling.
      const masked =
        /\.tsx?\.txt$/.test(entry.name) ||
        [
          "package.json.txt",
          "tsconfig.json.txt",
          "bun.lock.txt",
          "bunfig.toml.txt",
          ".gitignore.txt",
        ].includes(entry.name);
      out.push({
        relativePath: masked ? relChild.slice(0, -4) : relChild,
        content: await Bun.file(absChild).bytes(),
      });
    } else {
      throw new Error(`[template] expected a regular file at ${absChild}`);
    }
  }
}

export async function readAdminTemplate(): Promise<readonly ProjectTemplateFile[]> {
  const files: ProjectTemplateFile[] = [];
  await collectTemplateDirFiles(join(TEMPLATES_DIR, "admin"), "", files);
  for (const entry of [
    "api/src/index.ts",
    "api/src/contract.ts",
    "bunfig.toml",
    "styles.ts",
    "build.ts",
    "web/src/ui/controls.css",
    "web/index.html",
    "web/src/main.tsx",
    "demo/main.ts",
    "README.md",
  ]) {
    if (!files.some((file) => file.relativePath === entry)) {
      throw new Error(`[admin init] missing template asset admin/${entry}`);
    }
  }
  return files;
}

/** Builds the pure in-memory file list for a new project without touching any target directory. */
export async function readProjectTemplate(
  projectName: string,
  template: string = DEFAULT_TEMPLATE,
): Promise<readonly ProjectTemplateFile[]> {
  if (!isTemplateId(template)) {
    throw new Error(
      `[new] unknown template "${template}"; available templates: ${TEMPLATES.join(", ")}`,
    );
  }
  const trimmedName = projectName.trim();
  if (trimmedName.length === 0) {
    throw new Error("[new] project name cannot be empty");
  }
  const collected: ProjectTemplateFile[] = [];
  await collectTemplateDirFiles(join(TEMPLATES_DIR, template), "", collected);
  const byPath = new Map<string, Uint8Array>();
  for (const file of collected) {
    byPath.set(file.relativePath, file.content);
  }
  const existingTaktenBytes = byPath.get("takten.json");
  const existingConfig =
    existingTaktenBytes !== undefined
      ? (JSON.parse(new TextDecoder().decode(existingTaktenBytes)) as Record<string, unknown>)
      : {};
  const entry = existingConfig.entry ?? "src/main.ts";
  byPath.set(".takten/docs/game-ui.md", encodeUtf8(await readGameUiGuide()));
  byPath.set(
    "AGENTS.md",
    encodeUtf8(
      [
        "# Game UI",
        "",
        "Build HUDs, menus, dialogs and touch controls on the game canvas in Takten TSX.",
        "Use `@takten/ui` for layout and signals and `@takten/ui-kit` for controls.",
        "Keep HTML and React DOM in the browser host or admin site.",
        "",
        template === "action-2d"
          ? "Edit `src/hud.tsx`. Follow the Dash button through `src/setup.ts` and `src/main.ts`."
          : `Add \`hud.tsx\` beside \`${entry}\`. Route game input through \`ui.input\`.`,
        "Start with `.takten/docs/game-ui.md` or MCP `ui.guide`. Run `takten docs` to refresh the example.",
        "Run `takten check` and try the control in `takten dev` or inspect a live run with MCP `ui.layout_tree`.",
        "",
      ].join("\n"),
    ),
  );
  byPath.set(
    "takten.json",
    encodeUtf8(`${JSON.stringify({ ...existingConfig, name: trimmedName }, null, 2)}\n`),
  );
  byPath.set(
    "tsconfig.json",
    encodeUtf8(`${JSON.stringify({ extends: "./.takten/tsconfig.json" }, null, 2)}\n`),
  );
  byPath.set(
    "bunfig.toml",
    encodeUtf8('[fmt]\nprintWidth = 100\n\n[test]\npreload = ["@takten/build/tsx-preload"]\n'),
  );
  byPath.set(
    ".gitignore",
    encodeUtf8("node_modules\ndist\n/releases/\n.takten\n.env\n.env.*\n!.env.example\n"),
  );
  return Array.from(byPath, ([relativePath, content]) => ({ relativePath, content }));
}

/** Copies a template into a new or empty folder and adds the files every project has. Returns its path. */
export async function createProject(
  dir: string,
  template: string = DEFAULT_TEMPLATE,
  options: CreateProjectOptions = {},
): Promise<string> {
  if (!isTemplateId(template)) {
    throw new Error(
      `[new] unknown template "${template}"; available templates: ${TEMPLATES.join(", ")}`,
    );
  }
  const root = resolve(dir);
  const projectName = options.name?.trim() ?? basename(root);
  if (projectName.length === 0) {
    throw new Error("[new] project name cannot be empty");
  }
  if (existsSync(root) && !statSync(root).isDirectory()) {
    throw new Error(`[new] ${root} is a file`);
  }
  await mkdir(root, { recursive: true });
  if ((await readdir(root)).length > 0) throw new Error(`[new] ${root} is not empty`);
  for (const file of await readProjectTemplate(projectName, template)) {
    const dest = join(root, file.relativePath);
    await mkdir(dirname(dest), { recursive: true });
    await Bun.write(dest, file.content);
  }
  return root;
}
