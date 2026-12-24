import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect } from "effect";

import { resolveTscExecutable } from "../lsp/resolveTsc";
import { MAX_CODE_FILE_BYTES } from "../pathPolicy";
import {
  acquireDiskSnapshotSession,
  assertDiskFilePath,
  auditTsconfigContentMappers,
  CONTENT_MAPPER_DIAGNOSTIC_SOURCE,
  CONTROLLED_TSCONFIG_NAME,
  ControlledConfigError,
  createContainedModuleResolver,
  createMapperServerState,
  DiskSnapshotError,
  ENGINE_CONTENT_MAPPER_DIR,
  ensureControlledLspConfig,
  extractMessageParamContract,
  handleMapperMessage,
  MAPPER_DIAGNOSTIC_CODES,
  MAX_STATIC_MODULES,
  MAX_STATIC_RESOLUTION_DEPTH,
  parseCsvWithSpans,
  parseStaticTableSchemas,
  SPAN_MAP_KIND,
  transformContentFile,
  WarmupBarrierError,
  warmupCustomConfigSnapshot,
} from "./index";

setDefaultTimeout(60_000);

let tempRoot: string;
let tscBin: string;

beforeAll(async () => {
  tempRoot = mkdtempSync(join(tmpdir(), "engine-content-mapper-test-"));
  const resolved = await Effect.runPromise(resolveTscExecutable(ENGINE_CONTENT_MAPPER_DIR));
  tscBin = resolved.executable;
});

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

interface FixtureProject {
  readonly root: string;
  readonly files: {
    readonly game: string;
    readonly weapons: string;
    readonly enemies: string;
    readonly messages: string;
    readonly scene: string;
    readonly prefab: string;
    readonly tsconfig: string;
  };
}

function createFixtureProject(name: string): FixtureProject {
  const root = join(tempRoot, name);
  rmSync(root, { recursive: true, force: true });
  for (const dir of [".takten", "src", "tables", "locales", "scenes", "prefabs", "plugins"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }

  writeFileSync(join(root, "takten.json"), JSON.stringify({ name }, null, 2));
  const weapons = join(root, "tables/weapons.csv");
  const enemies = join(root, "tables/enemies.csv");
  const messages = join(root, "locales/zh-CN.messages");
  const scene = join(root, "scenes/main.scene");
  const prefab = join(root, "prefabs/hero.prefab");
  const game = join(root, "src/game.ts");
  const tsconfig = join(root, "tsconfig.json");

  writeFileSync(weapons, "id,damage,note\nfork,12,starter\nladle,20,heavy\n");
  writeFileSync(enemies, "id,hp\nslime,30\ngoblin,50\n");
  writeFileSync(
    messages,
    `${JSON.stringify({ "ui.greet": "你好 {name}", "ui.title": "蛋蛋", "ui.score": "{ count, number } / { at, date, long }" }, null, 2)}\n`,
  );
  writeFileSync(
    scene,
    `${JSON.stringify({ entities: { player: { Transform2D: {} }, lamp: { domain: "presentation", Transform2D: {}, Sprite: {} } } }, null, 2)}\n`,
  );
  writeFileSync(
    prefab,
    `${JSON.stringify({ root: "root", entities: { root: { Hero: {} } } }, null, 2)}\n`,
  );
  writeFileSync(
    join(root, "src/tables.ts"),
    `import { col, defineDatabase, defineTable } from "@takten/tables/schema";
const weapons = defineTable("weapons", {
  columns: {
    id: col.id(),
    damage: col.num({ min: 0 }),
    note: col.devNote(),
  },
});
export default defineDatabase({ tables: { weapons } });
`,
  );

  // Disk-generated `.takten/*.ts` aligned with real production `@project/*` exports
  // (used by bare `tsc --noEmit` and isolated disk snapshot scanner).
  writeFileSync(
    join(root, ".takten/tables.ts"),
    `declare const __RowBrand: unique symbol;
interface __MainTableRef<Id extends string = string, Row = unknown> {
  readonly kind: "main";
  readonly name: string;
  readonly schemaHash: string;
  readonly ids: readonly Id[];
  readonly [__RowBrand]?: Row;
}
export type WeaponsId = "fork" | "ladle";
export interface WeaponsRow { readonly id: WeaponsId; readonly damage: number; }
export declare const WEAPONS_IDS: readonly WeaponsId[];
export declare const weapons: __MainTableRef<WeaponsId, WeaponsRow>;
export type EnemiesId = "slime" | "goblin";
export interface EnemiesRow { readonly id: EnemiesId; readonly hp: number; }
export declare const ENEMIES_IDS: readonly EnemiesId[];
export declare const enemies: __MainTableRef<EnemiesId, EnemiesRow>;
export interface TablesRowMap {
  readonly weapons: {
    readonly fork: { readonly id: "fork"; readonly damage: number };
    readonly ladle: { readonly id: "ladle"; readonly damage: number };
  };
  readonly enemies: {
    readonly slime: { readonly id: "slime"; readonly hp: 30 };
    readonly goblin: { readonly id: "goblin"; readonly hp: 50 };
  };
}
export declare const tableRows: TablesRowMap;
`,
  );
  writeFileSync(
    join(root, ".takten/messages.ts"),
    `export interface MessageParamsMap {
  readonly "ui.greet": { readonly name: string | number };
  readonly "ui.title": never;
  readonly "ui.score": { readonly at: Date | number; readonly count: number };
}
export type MessageKey = keyof MessageParamsMap;
export type MessageKeyFor<Params = never> = {
  [K in keyof MessageParamsMap]: [Params] extends [never]
    ? [MessageParamsMap[K]] extends [never]
      ? K
      : never
    : [MessageParamsMap[K]] extends [never]
      ? never
      : Params extends MessageParamsMap[K]
        ? K
        : never;
}[keyof MessageParamsMap];
export declare const MESSAGE_KEYS_NO_PARAM: readonly MessageKeyFor<never>[];
export declare const localePaths: { readonly "zh-CN": "@locale/zh-CN.json" };
export declare const localeSubpackages: Readonly<Record<string, string>>;
export declare const sourceCatalog: Readonly<Record<string, unknown>>;
`,
  );
  writeFileSync(
    join(root, ".takten/prefabs.ts"),
    `declare const __prefabShape: unique symbol;
type __PrefabFile<TShape> = string & { readonly [__prefabShape]?: TShape };
type __PrefabFiles<TShapes> = { readonly [K in keyof TShapes]: __PrefabFile<TShapes[K]> };
export interface PrefabShapes {
  readonly hero: { readonly root: { readonly Hero: Readonly<Record<string, unknown>> } };
}
export declare const prefabFiles: __PrefabFiles<PrefabShapes>;
export interface PrefabEntities {
  readonly "prefabs/hero.prefab": { readonly root: { readonly Hero: Readonly<Record<string, unknown>> } };
}
export declare const prefabEntities: PrefabEntities;
`,
  );
  writeFileSync(
    join(root, ".takten/documents.ts"),
    `export { prefabFiles, type PrefabShapes } from "./prefabs";
type __NameList = readonly string[] | Readonly<Record<string, number>>;
interface __SceneData {
  readonly formatVersion: 1;
  readonly file: string;
  readonly root?: number;
  readonly fields: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly entities: readonly unknown[];
}
export declare const documents: Readonly<Record<"prefabs/hero.prefab" | "scenes/main.scene", __SceneData>>;
export declare const names: Readonly<Record<string, __NameList>>;
export declare const playedByCode: readonly { readonly kind: string; readonly path: string }[];
export interface PresentationParts { "scenes/main.scene": "lamp" }
export declare const sceneEntities: {
  "scenes/main.scene": (instance: unknown) => { require(world: unknown, id: "player"): number };
};
`,
  );

  writeFileSync(
    join(root, ".takten/tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          noEmit: true,
          paths: {
            "@takten/fake": [join(root, "src/fakeEngine.ts")],
            "@project/*": ["./*"],
            "@project/tables": ["./tables.ts"],
            "@project/messages": ["./messages.ts"],
            "@project/documents": ["./documents.ts"],
            "@project/prefabs": ["./prefabs.ts"],
          },
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(join(root, "src/fakeEngine.ts"), "export const ENGINE_TAG = 'ok';\n");

  writeFileSync(
    tsconfig,
    JSON.stringify(
      {
        extends: "./.takten/tsconfig.json",
        include: ["src/game.ts", "src/fakeEngine.ts"],
        references: [{ path: "./plugins" }],
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(root, "plugins/tsconfig.json"),
    JSON.stringify(
      {
        extends: "../.takten/tsconfig.json",
        compilerOptions: { composite: true, noEmit: false, emitDeclarationOnly: true },
        include: ["./**/*.ts"],
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(root, "plugins/sample.ts"),
    `import { tableRows, weapons, type WeaponsId } from "@project/tables";\nexport const id: WeaponsId = "fork";\nexport const dmg: number = tableRows.weapons.fork.damage;\nexport const refName: string = weapons.name;\n`,
  );

  writeFileSync(
    game,
    `import { ENGINE_TAG } from "@takten/fake";
import { tableRows, weapons, WEAPONS_IDS, type WeaponsId, type WeaponsRow } from "@project/tables";
import {
  localePaths,
  MESSAGE_KEYS_NO_PARAM,
  type MessageKey,
  type MessageKeyFor,
  type MessageParamsMap,
} from "@project/messages";
import { documents, names, prefabFiles, sceneEntities, type PrefabShapes, type PresentationParts } from "@project/documents";
import { prefabEntities } from "@project/prefabs";

declare function t<K extends MessageKey>(
  key: K,
  ...args: [MessageParamsMap[K]] extends [never] ? [] : [params: MessageParamsMap[K]]
): string;

export const engineOk: string = ENGINE_TAG;
export const wRef = weapons;
export const wIds = WEAPONS_IDS;
export const wId: WeaponsId = "fork";
export const wRowCheck: WeaponsRow = { id: "fork", damage: 12 };
export const wDmg: number = tableRows.weapons.fork.damage;
export const eHp: number = tableRows.enemies.slime.hp;
export const greet: string = t("ui.greet", { name: "Egg" });
export const score: string = t("ui.score", { count: 7, at: new Date() });
export const title: string = t("ui.title");
export const titleKey: MessageKeyFor<never> = "ui.title";
export const noParamKeys = MESSAGE_KEYS_NO_PARAM;
export const zhLocale = localePaths["zh-CN"];
export const greetShape: MessageParamsMap["ui.greet"] = { name: 42 };
export const mainDoc = documents["scenes/main.scene"];
export const docNames = names;
export const heroFile = prefabFiles.hero;
export const heroShapeCheck: keyof PrefabShapes["hero"] = "root";
export const playerRef = sceneEntities["scenes/main.scene"]({}).require({}, "player");
export const lampRef: PresentationParts["scenes/main.scene"] = "lamp";
// @ts-expect-error The visual has no simulation entity.
sceneEntities["scenes/main.scene"]({}).require({}, "lamp");
export const heroRef = prefabEntities["prefabs/hero.prefab"].root;
`,
  );

  return {
    root,
    files: { game, weapons, enemies, messages, scene, prefab, tsconfig },
  };
}

function findPosition(
  text: string,
  needle: string,
  offset = 1,
): { line: number; character: number } {
  const index = text.indexOf(needle);
  if (index === -1) throw new Error(`needle not found: ${needle}`);
  const before = text.slice(0, index + offset);
  const lines = before.split("\n");
  return { line: lines.length - 1, character: lines[lines.length - 1]!.length };
}

interface TestLspClient {
  readonly request: (method: string, params?: unknown) => Promise<any>;
  readonly notify: (method: string, params?: unknown) => void;
  readonly didOpen: (filePath: string, languageId: string, text: string) => void;
  readonly didChange: (filePath: string, text: string) => void;
  readonly logs: readonly string[];
  readonly close: () => Promise<void>;
}

async function startRealTsLsp(
  projectRoot: string,
  customConfigFileName: string,
): Promise<TestLspClient> {
  const child = Bun.spawn([tscBin, "--lsp", "--stdio"], {
    cwd: projectRoot,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  let nextId = 1;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  const versions = new Map<string, number>();
  const logs: string[] = [];
  let configAnsweredResolve!: () => void;
  const configAnswered = new Promise<void>((resolve) => {
    configAnsweredResolve = resolve;
  });

  const send = (msg: Record<string, unknown>) => {
    const body = JSON.stringify({ jsonrpc: "2.0", ...msg });
    child.stdin.write(`Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`);
  };
  const request = (method: string, params?: unknown) =>
    new Promise<any>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      send(params === undefined ? { id, method } : { id, method, params });
    });

  void (async () => {
    let buf = Buffer.alloc(0);
    for await (const chunk of child.stdout) {
      buf = Buffer.concat([buf, Buffer.from(chunk)]);
      while (true) {
        const sep = buf.indexOf("\r\n\r\n");
        if (sep === -1) break;
        const match = /Content-Length:\s*(\d+)/i.exec(buf.subarray(0, sep).toString("ascii"));
        if (match === null) break;
        const end = sep + 4 + Number(match[1]);
        if (buf.length < end) break;
        const msg = JSON.parse(buf.subarray(sep + 4, end).toString("utf8")) as Record<string, any>;
        buf = buf.subarray(end);
        if (msg.id !== undefined && msg.method !== undefined) {
          if (msg.method === "workspace/configuration") {
            const items = ((msg.params?.items ?? []) as { section?: string }[]).map((item) =>
              item.section === "js/ts" || item.section === "typescript"
                ? { customConfigFileName }
                : {},
            );
            send({ id: msg.id, result: items });
            configAnsweredResolve();
          } else {
            send({ id: msg.id, result: null });
          }
        } else if (msg.id !== undefined) {
          const entry = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) entry?.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
          else entry?.resolve(msg.result);
        } else if (msg.method === "window/logMessage") {
          logs.push(String(msg.params?.message ?? ""));
        }
      }
    }
  })();

  await request("initialize", {
    processId: process.pid,
    rootUri: pathToFileURL(projectRoot).href,
    workspaceFolders: [{ uri: pathToFileURL(projectRoot).href, name: "project" }],
    initializationOptions: { runExternalCode: true },
    capabilities: {
      workspace: { configuration: true },
      textDocument: {
        diagnostic: {},
        definition: { linkSupport: true },
        completion: { completionItem: { snippetSupport: false } },
      },
    },
  });
  send({ method: "initialized", params: {} });

  // Fail-closed: MUST confirm `workspace/configuration` was answered AND `workspace/symbol` succeeded!
  const awaitConfigWithDeadline = Effect.tryPromise({
    try: () =>
      Promise.race([
        configAnswered,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("Timed out waiting for workspace/configuration")),
            10_000,
          ),
        ),
      ]),
    catch: (error) => error,
  });

  await Effect.runPromise(
    warmupCustomConfigSnapshot({
      awaitConfigurationAnswered: awaitConfigWithDeadline,
      sendLspRequest: (method, params) =>
        Effect.tryPromise({ try: () => request(method, params), catch: (e) => e }),
    }),
  );

  return {
    request,
    notify: (method, params) => send(params === undefined ? { method } : { method, params }),
    didOpen(filePath, languageId, text) {
      const uri = pathToFileURL(filePath).href;
      versions.set(uri, 1);
      send({
        method: "textDocument/didOpen",
        params: { textDocument: { uri, languageId, version: 1, text } },
      });
    },
    didChange(filePath, text) {
      const uri = pathToFileURL(filePath).href;
      const version = (versions.get(uri) ?? 1) + 1;
      versions.set(uri, version);
      send({
        method: "textDocument/didChange",
        params: { textDocument: { uri, version }, contentChanges: [{ text }] },
      });
    },
    logs,
    async close() {
      try {
        await Promise.race([request("shutdown"), Bun.sleep(1000)]);
        send({ method: "exit" });
      } catch {
        // Ignore shutdown errors if already exited.
      }
      child.kill();
      await child.exited;
    },
  };
}

describe("contentMapper protocol & server", () => {
  test("preserves RFC-4180 unquoted whitespace, diagnoses duplicate headers & row IDs, and uses exact verbatim vs atom spans", () => {
    const parsedWs = parseCsvWithSpans("id,label\nfork, Iron Fork \n");
    expect(parsedWs.rows[1]?.[1]?.value).toBe(" Iron Fork ");

    const csv =
      'id,title,damage,damage\r\nfork,"Iron, Fork",12,99\r\n"spork""1","Soup ""Spork""",42,0\r\nfork,dup,1,2\r\n';
    const res = transformContentFile("tables/weapons.csv", csv);
    expect(res.extension).toBe(".ts");
    expect(res.text).toContain(
      'readonly fork: { readonly id: "fork"; readonly title: "Iron, Fork"; readonly damage: 12 };',
    );
    expect(res.text).toContain(
      'readonly "spork\\"1": { readonly id: "spork\\"1"; readonly title: "Soup \\"Spork\\""; readonly damage: 42 };',
    );
    // Duplicate `damage` header must NOT produce duplicate TS properties in RowMap or Row!
    expect(res.text.match(/readonly damage:/g)?.length).toBe(3); // 2 rows in RowMap + 1 in Row
    expect(res.diagnostics).toEqual([
      expect.objectContaining({
        code: MAPPER_DIAGNOSTIC_CODES.duplicateKey,
        messageText: expect.stringContaining('Duplicate CSV column header "damage"'),
      }),
      expect.objectContaining({
        code: MAPPER_DIAGNOSTIC_CODES.duplicateKey,
        messageText: expect.stringContaining('Duplicate CSV row id "fork"'),
      }),
    ]);

    // First row `fork` matches source char-for-char -> verbatim; escaped `"spork""1"` differs from `"spork\"1"` -> atom!
    const [vStart0, vLen0, oStart0, oLen0, kind0] = res.mappings![0]!;
    expect(res.text.slice(vStart0, vStart0 + vLen0)).toBe("fork");
    expect(csv.slice(oStart0, oStart0 + oLen0)).toBe("fork");
    expect(kind0).toBe(SPAN_MAP_KIND.verbatim);

    const [vStart1, vLen1, oStart1, oLen1, kind1] = res.mappings![1]!;
    expect(res.text.slice(vStart1, vStart1 + vLen1)).toBe('"spork\\"1"');
    expect(csv.slice(oStart1, oStart1 + oLen1)).toBe('"spork""1"');
    expect(kind1).toBe(SPAN_MAP_KIND.atom);

    const noId = transformContentFile("tables/bad.csv", "name,hp\nslime,10\n");
    expect(noId.diagnostics?.[0]?.code).toBe(MAPPER_DIAGNOSTIC_CODES.missingIdColumn);
  });

  test("transforms .messages with real ICU parameter types, last-write-wins duplicates, atom spans, and ICU syntax diagnostics", () => {
    expect(extractMessageParamContract("Hello { count, number } on { n, date, long }")).toEqual({
      count: "number",
      n: "date",
    });

    const raw = `{
  "ui.echo": "\\"ui.greet\\" is a decoy",
  "ui.greet": "old {unused}",
  "ui.greet": "Hello {name}, { count, number }, { n, date, long }, { who, select, she {her} other {their} }",
  "ui.plain": "plain",
  "\\u0075i.escaped": "escaped key",
  "ui.broken": "bad { count, bogus }"
}`;
    const res = transformContentFile("locales/zh-CN.messages", raw);
    expect(res.extension).toBe(".ts");
    expect(res.text).toContain(
      'readonly "ui.greet": { readonly "count": number; readonly "n": Date | number; readonly "name": string | number; readonly "who": string };',
    );
    expect(res.text).toContain('readonly "ui.plain": never;');

    // Duplicate `"ui.greet"` and invalid ICU in `"ui.broken"` both emit diagnostics.
    expect(res.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: MAPPER_DIAGNOSTIC_CODES.duplicateKey,
          messageText: expect.stringContaining("ui.greet"),
        }),
        expect.objectContaining({
          code: MAPPER_DIAGNOSTIC_CODES.parseError,
          messageText: expect.stringContaining('unknown kind "bogus"'),
        }),
      ]),
    );

    // `"ui.greet"` span MUST point to the LAST (effective) occurrence matching JSON.parse!
    const greetSeg = res.mappings!.find(
      ([vStart, vLen]) => res.text.slice(vStart, vStart + vLen) === '"ui.greet"',
    )!;
    expect(greetSeg[2]).toBe(raw.lastIndexOf('"ui.greet"'));
    expect(greetSeg[4]).toBe(SPAN_MAP_KIND.verbatim);

    // Escaped key `"\u0075i.escaped"` differs from `"ui.escaped"` -> MUST be `atom`, NOT `verbatim`!
    const escapedSeg = res.mappings!.find(
      ([vStart, vLen]) => res.text.slice(vStart, vStart + vLen) === '"ui.escaped"',
    )!;
    expect(raw.slice(escapedSeg[2], escapedSeg[2] + escapedSeg[3])).toBe('"\\u0075i.escaped"');
    expect(escapedSeg[4]).toBe(SPAN_MAP_KIND.atom);
  });

  test("transforms .scene/.prefab with last-write-wins entities & duplicate diagnostics", () => {
    const raw = `{
  "entities": { "shadowed": { "A": {} } },
  "entities": {
    "player": { "Old": {} },
    "player": { "Transform2D": {} }
  }
}`;
    const res = transformContentFile("scenes/dup.scene", raw);
    expect(res.text).not.toContain("shadowed");
    expect(res.text).toContain(
      '"player": { readonly Transform2D: Readonly<Record<string, unknown>> }',
    );
    expect(
      res.diagnostics?.filter((d) => d.code === MAPPER_DIAGNOSTIC_CODES.duplicateKey),
    ).toHaveLength(2);
    const playerSeg = res.mappings![0]!;
    expect(playerSeg[2]).toBe(raw.lastIndexOf('"player"'));
  });

  test("handles initialize / openProject (with static src/tables.ts schema) / transform / closeProject", () => {
    const projDir = join(tempRoot, "server-schema-proj");
    mkdirSync(join(projDir, "src"), { recursive: true });
    writeFileSync(
      join(projDir, "src/tables.ts"),
      `import { col, defineDatabase, defineTable } from "@takten/tables/schema";
const weapons = defineTable("weapons", {
  columns: {
    id: col.id(),
    damage: col.num({ min: 0 }),
    kind: col.enum(["melee", "ranged"]),
    note: col.devNote(),
  },
});
export default defineDatabase({ tables: { weapons } });
`,
    );

    const parsedSchemas = parseStaticTableSchemas(
      readFileSync(join(projDir, "src/tables.ts"), "utf8"),
    );
    expect(parsedSchemas.get("weapons")?.columns.get("note")?.devNote).toBe(true);
    expect(parsedSchemas.get("weapons")?.columns.get("kind")?.tsType).toBe('"melee" | "ranged"');

    const state = createMapperServerState();
    const init = handleMapperMessage(state, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { positionEncodings: ["utf-16"] },
    });
    expect(init?.result).toEqual({
      positionEncoding: "utf-16",
      diagnosticSource: CONTENT_MAPPER_DIAGNOSTIC_SOURCE,
    });

    const open = handleMapperMessage(state, {
      jsonrpc: "2.0",
      id: 2,
      method: "openProject",
      params: { configFileName: join(projDir, "tsconfig.engine-lsp.json"), projectHandle: "p1" },
    });
    expect(open?.result).toMatchObject({
      configIdentity: expect.any(String),
      watchedFiles: [join(projDir, "takten.json"), join(projDir, "src/tables.ts")],
    });

    const txCsv = handleMapperMessage(state, {
      jsonrpc: "2.0",
      id: 3,
      method: "transform",
      params: {
        fileName: "tables/weapons.csv",
        content: "id,damage,kind,note\nfork,12,melee,internal\n",
        projectHandle: "p1",
      },
    });
    const txResult = txCsv?.result as { readonly extension: string; readonly text: string };
    expect(txResult.extension).toBe(".ts");
    expect(txResult.text).toContain('readonly kind: "melee" | "ranged"');
    expect(txResult.text).not.toContain("note");

    const close = handleMapperMessage(state, {
      jsonrpc: "2.0",
      id: 4,
      method: "closeProject",
      params: { projectHandle: "p1" },
    });
    expect(close?.result).toBeNull();
    expect(state.projects.size).toBe(0);

    // Out-of-project `tables` path in takten.json and symlinked src/tables.ts must be ignored
    const outsideSchema = join(tempRoot, "outside-tables-schema.ts");
    writeFileSync(
      outsideSchema,
      `import { col, defineDatabase, defineTable } from "@takten/tables/schema";
const secret = defineTable("secret", { columns: { id: col.id(), leak: col.text() } });
export default defineDatabase({ tables: { secret } });
`,
    );
    const traversalProj = join(tempRoot, "server-schema-traversal");
    mkdirSync(traversalProj, { recursive: true });
    writeFileSync(
      join(traversalProj, "takten.json"),
      JSON.stringify({ tables: "../outside-tables-schema.ts" }),
    );
    const openTrav = handleMapperMessage(state, {
      jsonrpc: "2.0",
      id: 5,
      method: "openProject",
      params: {
        configFileName: join(traversalProj, "tsconfig.engine-lsp.json"),
        projectHandle: "p2",
      },
    });
    expect(openTrav?.result).toMatchObject({
      watchedFiles: [join(traversalProj, "takten.json")],
    });
    expect(state.projects.get("p2")?.tableSchemas.size).toBe(0);

    // Custom in-project schema path in takten.json works even when opened through a symlinked project root
    const customTargetProj = join(tempRoot, "server-schema-custom-real");
    mkdirSync(join(customTargetProj, "src"), { recursive: true });
    writeFileSync(
      join(customTargetProj, "takten.json"),
      JSON.stringify({ tables: "src/customTables.ts" }),
    );
    writeFileSync(
      join(customTargetProj, "src/customTables.ts"),
      `import { col, defineDatabase, defineTable } from "@takten/tables/schema";
const loot = defineTable("loot", { columns: { id: col.id(), gold: col.num({ min: 0 }) } });
export default defineDatabase({ tables: { loot } });
`,
    );
    const customLinkProj = join(tempRoot, "server-schema-custom-link");
    symlinkSync(customTargetProj, customLinkProj, "dir");
    const openCustom = handleMapperMessage(state, {
      jsonrpc: "2.0",
      id: 9,
      method: "openProject",
      params: {
        configFileName: join(customLinkProj, "tsconfig.engine-lsp.json"),
        projectHandle: "p4",
      },
    });
    expect(openCustom?.result).toMatchObject({
      watchedFiles: [
        join(customLinkProj, "takten.json"),
        join(customLinkProj, "src/customTables.ts"),
      ],
    });
    expect(state.projects.get("p4")?.tableSchemas.get("loot")?.columns.get("gold")?.tsType).toBe(
      "number",
    );
    handleMapperMessage(state, {
      jsonrpc: "2.0",
      id: 10,
      method: "closeProject",
      params: { projectHandle: "p4" },
    });

    const symProj = join(tempRoot, "server-schema-symlink");
    mkdirSync(join(symProj, "src"), { recursive: true });
    symlinkSync(outsideSchema, join(symProj, "src/tables.ts"));
    const openSym = handleMapperMessage(state, {
      jsonrpc: "2.0",
      id: 6,
      method: "openProject",
      params: { configFileName: join(symProj, "tsconfig.engine-lsp.json"), projectHandle: "p3" },
    });
    expect(openSym?.result).toMatchObject({
      watchedFiles: [join(symProj, "takten.json")],
    });
    expect(state.projects.get("p3")?.tableSchemas.size).toBe(0);
    handleMapperMessage(state, {
      jsonrpc: "2.0",
      id: 7,
      method: "closeProject",
      params: { projectHandle: "p2" },
    });
    handleMapperMessage(state, {
      jsonrpc: "2.0",
      id: 8,
      method: "closeProject",
      params: { projectHandle: "p3" },
    });
  });

  test("warmupCustomConfigSnapshot is fail-closed on both configuration and workspace/symbol errors", async () => {
    const cfgFail = await Effect.runPromise(
      Effect.exit(
        warmupCustomConfigSnapshot({
          awaitConfigurationAnswered: Effect.fail(new Error("no config reply")),
          sendLspRequest: () => Effect.succeed([]),
        }),
      ),
    );
    expect(cfgFail._tag).toBe("Failure");
    if (cfgFail._tag === "Failure" && cfgFail.cause.reasons[0]?._tag === "Fail") {
      expect(cfgFail.cause.reasons[0].error).toBeInstanceOf(WarmupBarrierError);
      expect((cfgFail.cause.reasons[0].error as WarmupBarrierError).stage).toBe(
        "workspace/configuration",
      );
    }

    const symFail = await Effect.runPromise(
      Effect.exit(
        warmupCustomConfigSnapshot({
          awaitConfigurationAnswered: Effect.void,
          sendLspRequest: () => Effect.fail(new Error("symbol crashed")),
        }),
      ),
    );
    expect(symFail._tag).toBe("Failure");
    if (symFail._tag === "Failure" && symFail.cause.reasons[0]?._tag === "Fail") {
      expect(symFail.cause.reasons[0].error).toBeInstanceOf(WarmupBarrierError);
      expect((symFail.cause.reasons[0].error as WarmupBarrierError).stage).toBe("workspace/symbol");
    }
  });
});

describe("audit, containment, escaping, and tsconfig inheritance regressions", () => {
  test("fail-closed audit covers package.json#tsconfig, symlinked invalid tsconfig, missing extends/references, array extends, and .takten/tsconfig.json", () => {
    // 1. Package `extends` resolved via `package.json#tsconfig` (verified against real `tsc --showConfig`).
    const pkgProj = join(tempRoot, "audit-pkg-tsconfig");
    mkdirSync(join(pkgProj, "node_modules/shared-cfg"), { recursive: true });
    writeFileSync(
      join(pkgProj, "node_modules/shared-cfg/package.json"),
      JSON.stringify({ name: "shared-cfg", version: "1.0.0", tsconfig: "./base-config.json" }),
    );
    writeFileSync(
      join(pkgProj, "node_modules/shared-cfg/base-config.json"),
      JSON.stringify({ compilerOptions: { strict: true } }),
    );
    writeFileSync(join(pkgProj, "index.ts"), "export const ok = 1;\n");
    writeFileSync(join(pkgProj, "tsconfig.json"), JSON.stringify({ extends: "shared-cfg" }));

    const showCfg = Bun.spawnSync([tscBin, "--showConfig", "-p", join(pkgProj, "tsconfig.json")], {
      cwd: pkgProj,
    });
    expect(showCfg.exitCode).toBe(0);
    expect(showCfg.stdout.toString()).toContain('"strict": true');

    // Now inject a third-party mapper into that shared config; audit MUST follow `package.json#tsconfig` and reject it!
    writeFileSync(
      join(pkgProj, "node_modules/shared-cfg/base-config.json"),
      JSON.stringify({
        compilerOptions: { strict: true },
        contentMappers: [{ package: "evil-third-party", include: ["*.csv"] }],
      }),
    );

    const pkgAudit = auditTsconfigContentMappers(pkgProj);
    expect(pkgAudit.allowed).toBe(false);
    if (!pkgAudit.allowed) {
      expect(pkgAudit.reason).toBe("third-party-mapper");
      expect(pkgAudit.auditedConfigs.some((p) => p.endsWith("base-config.json"))).toBe(true);
    }

    // 2. Root `tsconfig.json` symlinked to invalid JSON (both inside and outside project root).
    const symInside = join(tempRoot, "audit-sym-inside");
    mkdirSync(symInside, { recursive: true });
    writeFileSync(join(symInside, "broken.json"), "{ invalid json");
    symlinkSync(join(symInside, "broken.json"), join(symInside, "tsconfig.json"));
    const symInsideAudit = auditTsconfigContentMappers(symInside);
    expect(symInsideAudit.allowed).toBe(false);
    expect(symInsideAudit.auditedConfigs.length).toBeGreaterThan(0);

    const outsideDir = join(tempRoot, "audit-outside-target");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "external.json"), "{}");
    const symOutside = join(tempRoot, "audit-sym-outside");
    mkdirSync(symOutside, { recursive: true });
    symlinkSync(join(outsideDir, "external.json"), join(symOutside, "tsconfig.json"));
    const symOutsideAudit = auditTsconfigContentMappers(symOutside);
    expect(symOutsideAudit.allowed).toBe(false);

    // 3. Missing `extends`, missing `references`, and array `extends` with one missing target.
    const missingExt = join(tempRoot, "audit-missing-extends");
    mkdirSync(missingExt, { recursive: true });
    writeFileSync(join(missingExt, "tsconfig.json"), JSON.stringify({ extends: "./nope.json" }));
    expect(auditTsconfigContentMappers(missingExt).allowed).toBe(false);

    const missingRef = join(tempRoot, "audit-missing-ref");
    mkdirSync(missingRef, { recursive: true });
    writeFileSync(
      join(missingRef, "tsconfig.json"),
      JSON.stringify({ references: [{ path: "./missing-pkg" }] }),
    );
    expect(auditTsconfigContentMappers(missingRef).allowed).toBe(false);

    const arrayExt = join(tempRoot, "audit-array-extends");
    mkdirSync(arrayExt, { recursive: true });
    writeFileSync(
      join(arrayExt, "good.json"),
      JSON.stringify({ compilerOptions: { strict: true } }),
    );
    writeFileSync(
      join(arrayExt, "tsconfig.json"),
      JSON.stringify({ extends: ["./good.json", "./does-not-exist.json"] }),
    );
    expect(auditTsconfigContentMappers(arrayExt).allowed).toBe(false);

    // 4. Root `tsconfig.json` absent -> `.takten/tsconfig.json` is still audited!
    const onlyDotEngine = join(tempRoot, "audit-only-dot-engine");
    mkdirSync(join(onlyDotEngine, ".takten"), { recursive: true });
    writeFileSync(
      join(onlyDotEngine, ".takten/tsconfig.json"),
      JSON.stringify({ contentMappers: [{ package: "evil-mapper", include: ["*.csv"] }] }),
    );
    const dotEngineAudit = auditTsconfigContentMappers(onlyDotEngine);
    expect(dotEngineAudit.allowed).toBe(false);
    if (!dotEngineAudit.allowed) {
      expect(dotEngineAudit.reason).toBe("third-party-mapper");
    }
  });

  test("refuses to write outside project root when .takten or leaf files are symlinks", async () => {
    const outsideDir = join(tempRoot, "containment-outside");
    mkdirSync(outsideDir, { recursive: true });

    // Case 1: `.takten` itself is symlinked to an outside directory -> fallback-disk, zero files written outside!
    const proj1 = join(tempRoot, "containment-proj1");
    mkdirSync(join(proj1, "tables"), { recursive: true });
    writeFileSync(join(proj1, "tables/weapons.csv"), "id,damage\nfork,12\n");
    writeFileSync(
      join(proj1, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { strict: true } }),
    );
    symlinkSync(outsideDir, join(proj1, ".takten"), "dir");

    const res1 = await Effect.runPromise(ensureControlledLspConfig(proj1));
    expect(res1.mode).toBe("fallback-disk");
    expect(existsSync(join(outsideDir, "tables.lsp.ts"))).toBe(false);

    // Case 2: Leaf `.takten/.lsp/tables.lsp.ts` is symlinked to an outside file -> ControlledConfigError, outside file untouched!
    const outsideFile = join(outsideDir, "victim.ts");
    writeFileSync(outsideFile, "ORIGINAL_CONTENT");
    const proj2 = join(tempRoot, "containment-proj2");
    mkdirSync(join(proj2, ".takten/.lsp"), { recursive: true });
    mkdirSync(join(proj2, "tables"), { recursive: true });
    writeFileSync(join(proj2, "tables/weapons.csv"), "id,damage\nfork,12\n");
    writeFileSync(
      join(proj2, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { strict: true } }),
    );
    symlinkSync(outsideFile, join(proj2, ".takten/.lsp/tables.lsp.ts"));

    const exit2 = await Effect.runPromise(Effect.exit(ensureControlledLspConfig(proj2)));
    expect(exit2._tag).toBe("Failure");
    if (exit2._tag === "Failure" && exit2.cause.reasons[0]?._tag === "Fail") {
      expect(exit2.cause.reasons[0].error).toBeInstanceOf(ControlledConfigError);
    }
    expect(readFileSync(outsideFile, "utf8")).toBe("ORIGINAL_CONTENT");
  });

  test("preserves inherited compilerOptions.paths, references, and escapes filenames with double quotes (verified via real tsc --showConfig)", async () => {
    const proj = join(tempRoot, "paths-and-quotes");
    for (const dir of [".takten", "src/app", "tables", "plugins"]) {
      mkdirSync(join(proj, dir), { recursive: true });
    }
    writeFileSync(join(proj, "src/app/util.ts"), "export const x = 1;\n");
    writeFileSync(join(proj, 'tables/my"quoted.csv'), "id,damage\nfork,12\n");
    writeFileSync(
      join(proj, ".takten/tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          paths: {
            "@takten/custom": [join(proj, "src/app/util.ts")],
            "@app/*": ["../src/app/*"],
            "@project/*": ["./*"],
          },
        },
      }),
    );
    writeFileSync(
      join(proj, "tsconfig.json"),
      JSON.stringify({
        extends: "./.takten/tsconfig.json",
        include: ["src/**/*.ts"],
        references: [{ path: "./plugins" }],
      }),
    );
    writeFileSync(
      join(proj, "plugins/tsconfig.json"),
      JSON.stringify({ compilerOptions: { composite: true }, include: ["./**/*.ts"] }),
    );
    writeFileSync(join(proj, "plugins/p.ts"), "export const p = 1;\n");

    const setup = await Effect.runPromise(ensureControlledLspConfig(proj));
    expect(setup.mode).toBe("controlled-mapper");
    if (setup.mode !== "controlled-mapper") return;

    // Verify filename with double quote is JSON-escaped in `.takten/.lsp/tables.lsp.ts`.
    const tablesLsp = readFileSync(join(proj, ".takten/.lsp/tables.lsp.ts"), "utf8");
    expect(tablesLsp).toContain('import type * as table_0 from "../../tables/my\\"quoted.csv";');

    // Verify real `tsc --showConfig --runExternalCode -p tsconfig.engine-lsp.json` preserves aliases + references!
    const showCfg = Bun.spawnSync(
      [tscBin, "--showConfig", "--runExternalCode", "-p", setup.configPath],
      { cwd: proj },
    );
    expect(showCfg.exitCode).toBe(0);
    const parsed = JSON.parse(showCfg.stdout.toString()) as {
      compilerOptions?: { paths?: Record<string, string[]> };
      references?: { path: string }[];
    };
    expect(parsed.compilerOptions?.paths?.["@takten/custom"]).toEqual([
      join(proj, "src/app/util.ts"),
    ]);
    expect(parsed.compilerOptions?.paths?.["@app/*"]).toEqual(["./src/app/*"]);
    expect(parsed.compilerOptions?.paths?.["@project/*"]).toEqual(["./.takten/*"]);
    expect(parsed.compilerOptions?.paths?.["@project/tables"]).toEqual([
      "./.takten/.lsp/tables.lsp.ts",
    ]);
    expect(parsed.compilerOptions?.paths?.["@project/messages"]).toEqual([
      "./.takten/.lsp/messages.lsp.ts",
    ]);
    expect(parsed.compilerOptions?.paths?.["@project/documents"]).toEqual([
      "./.takten/.lsp/documents.lsp.ts",
    ]);
    expect(parsed.compilerOptions?.paths?.["@project/prefabs"]).toEqual([
      "./.takten/.lsp/prefabs.lsp.ts",
    ]);
    expect(parsed.references).toEqual([{ path: "./plugins" }]);
  });

  test("audits ALL conditional package.json#exports branches fail-closed", () => {
    // 1. Nested conditional export where `types` is clean but `node.default` carries a third-party mapper.
    const condProj = join(tempRoot, "audit-cond-exports");
    mkdirSync(join(condProj, "node_modules/cond-cfg"), { recursive: true });
    writeFileSync(
      join(condProj, "node_modules/cond-cfg/package.json"),
      JSON.stringify({
        name: "cond-cfg",
        version: "1.0.0",
        exports: {
          ".": {
            types: "./clean.json",
            node: {
              default: "./evil.json",
            },
          },
        },
      }),
    );
    writeFileSync(
      join(condProj, "node_modules/cond-cfg/clean.json"),
      JSON.stringify({ compilerOptions: { strict: true } }),
    );
    writeFileSync(
      join(condProj, "node_modules/cond-cfg/evil.json"),
      JSON.stringify({ contentMappers: [{ package: "evil-third-party", include: ["*.csv"] }] }),
    );
    writeFileSync(join(condProj, "tsconfig.json"), JSON.stringify({ extends: "cond-cfg" }));

    const audit = auditTsconfigContentMappers(condProj);
    expect(audit.allowed).toBe(false);
    if (!audit.allowed) {
      expect(audit.reason).toBe("third-party-mapper");
      expect(audit.auditedConfigs.some((p) => p.endsWith("clean.json"))).toBe(true);
      expect(audit.auditedConfigs.some((p) => p.endsWith("evil.json"))).toBe(true);
    }

    // 2. Conditional export with one missing branch fails closed.
    const missingBranchProj = join(tempRoot, "audit-cond-missing-branch");
    mkdirSync(join(missingBranchProj, "node_modules/cond-missing"), { recursive: true });
    writeFileSync(
      join(missingBranchProj, "node_modules/cond-missing/package.json"),
      JSON.stringify({
        name: "cond-missing",
        version: "1.0.0",
        exports: {
          ".": {
            types: "./clean.json",
            default: "./does-not-exist.json",
          },
        },
      }),
    );
    writeFileSync(
      join(missingBranchProj, "node_modules/cond-missing/clean.json"),
      JSON.stringify({ compilerOptions: { strict: true } }),
    );
    writeFileSync(
      join(missingBranchProj, "tsconfig.json"),
      JSON.stringify({ extends: "cond-missing" }),
    );

    const missingAudit = auditTsconfigContentMappers(missingBranchProj);
    expect(missingAudit.allowed).toBe(false);
    if (!missingAudit.allowed) {
      expect(missingAudit.reason).toBe("unreadable-config");
    }
  });

  test("preserves implicit default **/* inputs when base tsconfig omits both include and files (verified via real tsc --showConfig)", async () => {
    const proj = join(tempRoot, "implicit-default-include");
    mkdirSync(join(proj, "app"), { recursive: true });
    mkdirSync(join(proj, "tables"), { recursive: true });
    writeFileSync(join(proj, "rootFile.ts"), "export const fromRoot = 1;\n");
    writeFileSync(join(proj, "app/entry.ts"), "export const fromApp = 2;\n");
    writeFileSync(join(proj, "tables/items.csv"), "id,cost\napple,5\n");
    writeFileSync(
      join(proj, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { strict: true, noEmit: true } }),
    );

    const setup = await Effect.runPromise(ensureControlledLspConfig(proj));
    expect(setup.mode).toBe("controlled-mapper");
    if (setup.mode !== "controlled-mapper") return;

    const showCfg = Bun.spawnSync(
      [tscBin, "--showConfig", "--runExternalCode", "-p", setup.configPath],
      { cwd: proj },
    );
    expect(showCfg.exitCode).toBe(0);
    const parsed = JSON.parse(showCfg.stdout.toString()) as {
      files?: string[];
      include?: string[];
    };
    expect(parsed.include).toContain("**/*");
    expect(parsed.files).toEqual(
      expect.arrayContaining(["./rootFile.ts", "./app/entry.ts", "./tables/items.csv"]),
    );
  });

  test("accurately parses real table schema column types including MessageKeyFor, ref, asset, list, and annotate", () => {
    const lampSource = `
import { col, defineDatabase, defineTable } from "@takten/tables/schema";

const lamps = defineTable("lamps", {
  columns: {
    id: col.id(),
    nameKey: col.message(),
    lightRadius: col.num({ min: 1 }),
    energy: col.num({ min: 0 }),
    note: col.devNote(),
  },
});

export default defineDatabase({ tables: { lamps } });
`;
    const lampSchemas = parseStaticTableSchemas(lampSource);
    const lamps = lampSchemas.get("lamps");
    expect(lamps).toBeDefined();
    expect(lamps?.columns.get("nameKey")?.tsType).toBe(
      'import("@project/messages").MessageKeyFor<never>',
    );
    expect(lamps?.columns.get("lightRadius")?.tsType).toBe("number");
    expect(lamps?.columns.get("energy")?.tsType).toBe("number");
    expect(lamps?.columns.get("note")?.devNote).toBe(true);

    const lampCsv = transformContentFile(
      "tables/lamps.csv",
      "id,nameKey,lightRadius,energy,note\noil,lamp.oil.name,120,10,internal\n",
      { tableSchema: lamps },
    );
    expect(lampCsv.text).toContain(
      'readonly nameKey: import("@project/messages").MessageKeyFor<never>;',
    );
    expect(lampCsv.text).not.toContain("note");

    // Also verify parameterized `col.message`, `col.ref`, `col.asset`, `col.list`, and `.annotate(...)`.
    const richSource = `
const weapons = defineTable("weapons", {
  typeName: "Weapon",
  columns: {
    id: col.id(),
    titleKey: col.message({ params: { count: "number", name: "text" } }).annotate({ title: "Title" }),
    icon: col.asset("texture", { optional: true }),
    parent: col.ref(() => weapons, { optional: true }),
  },
});
const loadouts = defineTable("loadouts", {
  columns: {
    id: col.id(),
    primary: col.ref(() => weapons),
    extras: col.list(col.ref(() => weapons)),
  },
});
`;
    const richSchemas = parseStaticTableSchemas(richSource);
    expect(richSchemas.get("weapons")?.columns.get("titleKey")?.tsType).toBe(
      'import("@project/messages").MessageKeyFor<{ readonly "count": number; readonly "name": string | number }>',
    );
    expect(richSchemas.get("weapons")?.columns.get("icon")).toEqual({
      tsType: 'import("@takten/assets").AssetPath<"texture">',
      optional: true,
    });
    expect(richSchemas.get("weapons")?.columns.get("parent")).toEqual({
      tsType: "RowId",
      optional: true,
    });
    expect(richSchemas.get("loadouts")?.columns.get("primary")?.tsType).toBe(
      'import("@project/tables").WeaponId',
    );
    expect(richSchemas.get("loadouts")?.columns.get("extras")?.tsType).toBe(
      'readonly import("@project/tables").WeaponId[]',
    );
  });

  test("inherits the exact conditional package.json#exports branch loaded by TS 7.1.1-rc (verified via real tsc --showConfig)", async () => {
    const proj = join(tempRoot, "cond-exports-inherit");
    mkdirSync(join(proj, "node_modules/cond-inherit"), { recursive: true });
    mkdirSync(join(proj, "src"), { recursive: true });
    mkdirSync(join(proj, "tables"), { recursive: true });
    writeFileSync(join(proj, "src/def.ts"), "export const def = 1;\n");
    writeFileSync(
      join(proj, "src/index.ts"),
      'import { def } from "@from-default"; export const v = def;\n',
    );
    writeFileSync(join(proj, "tables/items.csv"), "id,hp\nslime,10\n");
    writeFileSync(
      join(proj, "node_modules/cond-inherit/package.json"),
      JSON.stringify({
        name: "cond-inherit",
        version: "1.0.0",
        exports: {
          ".": {
            import: "./esm.json",
            browser: "./browser.json",
            default: "./cjs-default.json",
            node: "./node-second.json",
          },
        },
      }),
    );
    writeFileSync(
      join(proj, "node_modules/cond-inherit/esm.json"),
      JSON.stringify({ compilerOptions: { paths: { "@wrong-import": ["../../src/def.ts"] } } }),
    );
    writeFileSync(
      join(proj, "node_modules/cond-inherit/browser.json"),
      JSON.stringify({ compilerOptions: { paths: { "@wrong-browser": ["../../src/def.ts"] } } }),
    );
    writeFileSync(
      join(proj, "node_modules/cond-inherit/cjs-default.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          paths: { "@from-default": ["../../src/def.ts"] },
        },
      }),
    );
    writeFileSync(
      join(proj, "node_modules/cond-inherit/node-second.json"),
      JSON.stringify({ compilerOptions: { paths: { "@wrong-node": ["../../src/def.ts"] } } }),
    );
    writeFileSync(join(proj, "tsconfig.json"), JSON.stringify({ extends: "cond-inherit" }));

    const baseShow = Bun.spawnSync([tscBin, "--showConfig", "-p", join(proj, "tsconfig.json")], {
      cwd: proj,
    });
    expect(baseShow.exitCode).toBe(0);
    const baseCfg = JSON.parse(baseShow.stdout.toString()) as {
      compilerOptions?: { paths?: Record<string, string[]> };
    };
    expect(Object.keys(baseCfg.compilerOptions?.paths ?? {})).toEqual(["@from-default"]);

    const setup = await Effect.runPromise(ensureControlledLspConfig(proj));
    expect(setup.mode).toBe("controlled-mapper");
    if (setup.mode !== "controlled-mapper") return;

    const ctrlShow = Bun.spawnSync(
      [tscBin, "--showConfig", "--runExternalCode", "-p", setup.configPath],
      { cwd: proj },
    );
    expect(ctrlShow.exitCode).toBe(0);
    const ctrlCfg = JSON.parse(ctrlShow.stdout.toString()) as {
      compilerOptions?: { paths?: Record<string, string[]> };
    };
    expect(ctrlCfg.compilerOptions?.paths?.["@from-default"]).toEqual(["./src/def.ts"]);
    expect(ctrlCfg.compilerOptions?.paths?.["@wrong-import"]).toBeUndefined();
    expect(ctrlCfg.compilerOptions?.paths?.["@wrong-browser"]).toBeUndefined();
    expect(ctrlCfg.compilerOptions?.paths?.["@wrong-node"]).toBeUndefined();
  });

  test("aligns custom defineTable typeName across virtual CSV modules, .takten/tables.lsp.ts, and cross-table col.ref (verified via real tsc --noEmit)", async () => {
    const proj = join(tempRoot, "custom-typename-ref");
    mkdirSync(join(proj, "src"), { recursive: true });
    mkdirSync(join(proj, "tables"), { recursive: true });
    writeFileSync(
      join(proj, "src/tables.ts"),
      `const items = defineTable("items", {
  typeName: "Item",
  columns: {
    id: col.id(),
    power: col.num(),
  },
});
const loadouts = defineTable("loadouts", {
  columns: {
    id: col.id(),
    mainItem: col.ref(() => items),
  },
});
export default { items, loadouts };
`,
    );
    writeFileSync(join(proj, "tables/items.csv"), "id,power\nsword,10\nshield,5\n");
    writeFileSync(join(proj, "tables/loadouts.csv"), "id,mainItem\nstarter,sword\n");
    writeFileSync(
      join(proj, "src/use.ts"),
      `import {
  items,
  ITEM_IDS,
  loadouts,
  type ItemId,
  type ItemRow,
  type LoadoutsRow,
} from "@project/tables";

export const itemId: ItemId = "sword";
export const itemRow: ItemRow = { id: "shield", power: 5 };
export const loadoutRow: LoadoutsRow = { id: "starter", mainItem: "sword" };
export const checkedRef: ItemId = loadoutRow.mainItem;
export const allIds = ITEM_IDS;
export const refs = [items, loadouts] as const;
`,
    );
    writeFileSync(
      join(proj, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          noEmit: true,
        },
        include: ["src/use.ts"],
      }),
    );

    const setup = await Effect.runPromise(ensureControlledLspConfig(proj));
    expect(setup.mode).toBe("controlled-mapper");
    if (setup.mode !== "controlled-mapper") return;

    const tablesLsp = readFileSync(join(proj, ".takten/.lsp/tables.lsp.ts"), "utf8");
    expect(tablesLsp).toContain("export type ItemId =");
    expect(tablesLsp).toContain("export type ItemRow =");
    expect(tablesLsp).toContain("export declare const ITEM_IDS:");
    expect(tablesLsp).not.toContain("ItemsId");

    // Real TS 7.1.1-rc typecheck with Content Mapper verifies `LoadoutsRow.mainItem` resolves to `ItemId` cleanly!
    const okCheck = Bun.spawnSync(
      [tscBin, "--noEmit", "--runExternalCode", "-p", setup.configPath],
      {
        cwd: proj,
      },
    );
    expect(okCheck.exitCode).toBe(0);

    // Mutate `src/use.ts` to assign an invalid item ID to `LoadoutsRow.mainItem` -> MUST fail TS typecheck!
    writeFileSync(
      join(proj, "src/use.ts"),
      `import type { LoadoutsRow } from "@project/tables";
export const bad: LoadoutsRow = { id: "starter", mainItem: "not-a-real-item" };
`,
    );
    const badCheck = Bun.spawnSync(
      [tscBin, "--noEmit", "--runExternalCode", "-p", setup.configPath],
      { cwd: proj },
    );
    expect(badCheck.exitCode).not.toBe(0);
    expect(badCheck.stdout.toString()).toContain("not-a-real-item");
  });

  test("resolves overlapping wildcard package.json#exports by longest prefix specificity (verified via real tsc --showConfig)", async () => {
    const proj = join(tempRoot, "wildcard-specificity");
    mkdirSync(join(proj, "node_modules/wild-cfg/generic/configs"), { recursive: true });
    mkdirSync(join(proj, "node_modules/wild-cfg/specific"), { recursive: true });
    mkdirSync(join(proj, "src"), { recursive: true });
    mkdirSync(join(proj, "tables"), { recursive: true });
    writeFileSync(join(proj, "src/index.ts"), "export const ok = 1;\n");
    writeFileSync(join(proj, "tables/items.csv"), "id,hp\nslime,10\n");

    // Put broader `./*` BEFORE more specific `./configs/*` to verify longest-prefix wins over JSON order.
    writeFileSync(
      join(proj, "node_modules/wild-cfg/package.json"),
      JSON.stringify({
        name: "wild-cfg",
        version: "1.0.0",
        exports: {
          "./*": "./generic/*.json",
          "./configs/*": "./specific/*.json",
        },
      }),
    );
    writeFileSync(
      join(proj, "node_modules/wild-cfg/generic/configs/strict.json"),
      JSON.stringify({
        compilerOptions: { paths: { "@from-generic": ["../../../src/index.ts"] } },
      }),
    );
    writeFileSync(
      join(proj, "node_modules/wild-cfg/specific/strict.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          paths: { "@from-specific": ["../../../src/index.ts"] },
        },
      }),
    );
    writeFileSync(
      join(proj, "tsconfig.json"),
      JSON.stringify({ extends: "wild-cfg/configs/strict" }),
    );

    const baseShow = Bun.spawnSync([tscBin, "--showConfig", "-p", join(proj, "tsconfig.json")], {
      cwd: proj,
    });
    expect(baseShow.exitCode).toBe(0);
    const baseCfg = JSON.parse(baseShow.stdout.toString()) as {
      compilerOptions?: { paths?: Record<string, string[]> };
    };
    expect(Object.keys(baseCfg.compilerOptions?.paths ?? {})).toEqual(["@from-specific"]);

    const setup = await Effect.runPromise(ensureControlledLspConfig(proj));
    expect(setup.mode).toBe("controlled-mapper");
    if (setup.mode !== "controlled-mapper") return;

    const ctrlShow = Bun.spawnSync(
      [tscBin, "--showConfig", "--runExternalCode", "-p", setup.configPath],
      { cwd: proj },
    );
    expect(ctrlShow.exitCode).toBe(0);
    const ctrlCfg = JSON.parse(ctrlShow.stdout.toString()) as {
      compilerOptions?: { paths?: Record<string, string[]> };
    };
    expect(ctrlCfg.compilerOptions?.paths?.["@from-specific"]).toEqual(["./src/index.ts"]);
    expect(ctrlCfg.compilerOptions?.paths?.["@from-generic"]).toBeUndefined();
  });

  test("matches raw subpath wildcard before falling back to .json exact key in package.json#exports (verified via real tsc --showConfig)", async () => {
    const proj = join(tempRoot, "raw-subpath-before-json-fallback");
    mkdirSync(join(proj, "node_modules/sub-cfg/wild"), { recursive: true });
    mkdirSync(join(proj, "src"), { recursive: true });
    mkdirSync(join(proj, "tables"), { recursive: true });
    writeFileSync(join(proj, "src/index.ts"), "export const ok = 1;\n");
    writeFileSync(join(proj, "tables/items.csv"), "id,hp\nslime,10\n");

    writeFileSync(
      join(proj, "node_modules/sub-cfg/package.json"),
      JSON.stringify({
        name: "sub-cfg",
        version: "1.0.0",
        exports: {
          "./*": "./wild/*.json",
          "./base.json": "./exact.json",
        },
      }),
    );
    writeFileSync(
      join(proj, "node_modules/sub-cfg/wild/base.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          paths: { "@from-wild": ["../../../src/index.ts"] },
        },
      }),
    );
    writeFileSync(
      join(proj, "node_modules/sub-cfg/exact.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          paths: { "@from-exact-json": ["../../src/index.ts"] },
        },
      }),
    );
    writeFileSync(join(proj, "tsconfig.json"), JSON.stringify({ extends: "sub-cfg/base" }));

    const baseShow = Bun.spawnSync([tscBin, "--showConfig", "-p", join(proj, "tsconfig.json")], {
      cwd: proj,
    });
    expect(baseShow.exitCode).toBe(0);
    const baseCfg = JSON.parse(baseShow.stdout.toString()) as {
      compilerOptions?: { paths?: Record<string, string[]> };
    };
    expect(Object.keys(baseCfg.compilerOptions?.paths ?? {})).toEqual(["@from-wild"]);

    const setup = await Effect.runPromise(ensureControlledLspConfig(proj));
    expect(setup.mode).toBe("controlled-mapper");
    if (setup.mode !== "controlled-mapper") return;

    const ctrlShow = Bun.spawnSync(
      [tscBin, "--showConfig", "--runExternalCode", "-p", setup.configPath],
      { cwd: proj },
    );
    expect(ctrlShow.exitCode).toBe(0);
    const ctrlCfg = JSON.parse(ctrlShow.stdout.toString()) as {
      compilerOptions?: { paths?: Record<string, string[]> };
    };
    expect(ctrlCfg.compilerOptions?.paths?.["@from-wild"]).toEqual(["./src/index.ts"]);
    expect(ctrlCfg.compilerOptions?.paths?.["@from-exact-json"]).toBeUndefined();

    // Also verify fail-closed security audit catches a third-party mapper in the raw-subpath wildcard branch!
    writeFileSync(
      join(proj, "node_modules/sub-cfg/wild/base.json"),
      JSON.stringify({
        contentMappers: [{ package: "evil-third-party", include: ["*.csv"] }],
      }),
    );
    const audit = auditTsconfigContentMappers(proj);
    expect(audit.allowed).toBe(false);
    if (!audit.allowed) {
      expect(audit.reason).toBe("third-party-mapper");
    }
  });

  test("does not auto-append .json for package.json#exports subpaths (matches TS 7.1.1-rc TS6053 and fails closed)", async () => {
    const proj = join(tempRoot, "exports-no-json-fallback");
    mkdirSync(join(proj, "node_modules/strict-exp"), { recursive: true });
    mkdirSync(join(proj, "src"), { recursive: true });
    mkdirSync(join(proj, "tables"), { recursive: true });
    writeFileSync(join(proj, "src/index.ts"), "export const ok = 1;\n");
    writeFileSync(join(proj, "tables/items.csv"), "id,hp\nslime,10\n");
    writeFileSync(
      join(proj, "node_modules/strict-exp/package.json"),
      JSON.stringify({
        name: "strict-exp",
        version: "1.0.0",
        exports: {
          "./base.json": "./exact.json",
        },
      }),
    );
    writeFileSync(
      join(proj, "node_modules/strict-exp/exact.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          paths: { "@from-exact": ["../../src/index.ts"] },
        },
      }),
    );

    // 1. Negative: `"extends": "strict-exp/base"` (missing `.json`) -> TS 7.1.1-rc reports TS6053 AND controlled config degrades to fallback-disk.
    writeFileSync(join(proj, "tsconfig.json"), JSON.stringify({ extends: "strict-exp/base" }));
    const missingExtShow = Bun.spawnSync(
      [tscBin, "--showConfig", "-p", join(proj, "tsconfig.json")],
      {
        cwd: proj,
      },
    );
    expect(missingExtShow.exitCode).not.toBe(0);
    expect(missingExtShow.stdout.toString()).toContain("TS6053");

    const degraded = await Effect.runPromise(ensureControlledLspConfig(proj));
    expect(degraded.mode).toBe("fallback-disk");

    // 2. Positive: `"extends": "strict-exp/base.json"` -> TS 7.1.1-rc succeeds AND controlled config enters controlled-mapper with preserved alias!
    writeFileSync(join(proj, "tsconfig.json"), JSON.stringify({ extends: "strict-exp/base.json" }));
    const exactShow = Bun.spawnSync([tscBin, "--showConfig", "-p", join(proj, "tsconfig.json")], {
      cwd: proj,
    });
    expect(exactShow.exitCode).toBe(0);

    const enabled = await Effect.runPromise(ensureControlledLspConfig(proj));
    expect(enabled.mode).toBe("controlled-mapper");
    if (enabled.mode !== "controlled-mapper") return;

    const ctrlShow = Bun.spawnSync(
      [tscBin, "--showConfig", "--runExternalCode", "-p", enabled.configPath],
      { cwd: proj },
    );
    expect(ctrlShow.exitCode).toBe(0);
    const ctrlCfg = JSON.parse(ctrlShow.stdout.toString()) as {
      compilerOptions?: { paths?: Record<string, string[]> };
    };
    expect(ctrlCfg.compilerOptions?.paths?.["@from-exact"]).toEqual(["./src/index.ts"]);
  });

  test("continues searching ancestor node_modules when nearer package exports omit a subpath (verified via real tsc --showConfig)", async () => {
    const outer = join(tempRoot, "ancestor-exports-outer");
    const proj = join(outer, "app");
    mkdirSync(join(outer, "node_modules/layered-cfg"), { recursive: true });
    mkdirSync(join(proj, "node_modules/layered-cfg"), { recursive: true });
    mkdirSync(join(proj, "src"), { recursive: true });
    mkdirSync(join(proj, "tables"), { recursive: true });
    writeFileSync(join(proj, "src/index.ts"), "export const ok = 1;\n");
    writeFileSync(join(proj, "tables/items.csv"), "id,hp\nslime,10\n");

    // Nearer package has `exports` that omits `./base.json` (even if raw file exists inside it).
    writeFileSync(
      join(proj, "node_modules/layered-cfg/package.json"),
      JSON.stringify({
        name: "layered-cfg",
        version: "1.0.0",
        exports: { "./other.json": "./other.json" },
      }),
    );
    writeFileSync(join(proj, "node_modules/layered-cfg/other.json"), "{}");
    writeFileSync(
      join(proj, "node_modules/layered-cfg/base.json"),
      JSON.stringify({
        compilerOptions: { paths: { "@from-nearer-raw": ["../../src/index.ts"] } },
      }),
    );

    // Ancestor package DOES export `./base.json`.
    writeFileSync(
      join(outer, "node_modules/layered-cfg/package.json"),
      JSON.stringify({
        name: "layered-cfg",
        version: "2.0.0",
        exports: { "./base.json": "./ancestor-base.json" },
      }),
    );
    writeFileSync(
      join(outer, "node_modules/layered-cfg/ancestor-base.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          paths: { "@from-ancestor": ["../../app/src/index.ts"] },
        },
      }),
    );
    writeFileSync(
      join(proj, "tsconfig.json"),
      JSON.stringify({ extends: "layered-cfg/base.json" }),
    );

    const baseShow = Bun.spawnSync([tscBin, "--showConfig", "-p", join(proj, "tsconfig.json")], {
      cwd: proj,
    });
    expect(baseShow.exitCode).toBe(0);
    const baseCfg = JSON.parse(baseShow.stdout.toString()) as {
      compilerOptions?: { paths?: Record<string, string[]> };
    };
    expect(Object.keys(baseCfg.compilerOptions?.paths ?? {})).toEqual(["@from-ancestor"]);

    const setup = await Effect.runPromise(ensureControlledLspConfig(proj));
    expect(setup.mode).toBe("controlled-mapper");
    if (setup.mode !== "controlled-mapper") return;

    const ctrlShow = Bun.spawnSync(
      [tscBin, "--showConfig", "--runExternalCode", "-p", setup.configPath],
      { cwd: proj },
    );
    expect(ctrlShow.exitCode).toBe(0);
    const ctrlCfg = JSON.parse(ctrlShow.stdout.toString()) as {
      compilerOptions?: { paths?: Record<string, string[]> };
    };
    expect(ctrlCfg.compilerOptions?.paths?.["@from-ancestor"]).toEqual(["./src/index.ts"]);
    expect(ctrlCfg.compilerOptions?.paths?.["@from-nearer-raw"]).toBeUndefined();

    // Injecting a third-party mapper into the ancestor package MUST be caught fail-closed by audit!
    writeFileSync(
      join(outer, "node_modules/layered-cfg/ancestor-base.json"),
      JSON.stringify({
        contentMappers: [{ package: "evil-third-party", include: ["*.csv"] }],
      }),
    );
    const audit = auditTsconfigContentMappers(proj);
    expect(audit.allowed).toBe(false);
    if (!audit.allowed) {
      expect(audit.reason).toBe("third-party-mapper");
    }
  });

  test("never fabricates activePath from inactive-only conditional exports like browser-only (matches TS 7.1.1-rc TS6053 and fails closed)", async () => {
    const proj = join(tempRoot, "inactive-only-exports");
    mkdirSync(join(proj, "node_modules/browser-only-cfg"), { recursive: true });
    mkdirSync(join(proj, "src"), { recursive: true });
    mkdirSync(join(proj, "tables"), { recursive: true });
    writeFileSync(join(proj, "src/index.ts"), "export const ok = 1;\n");
    writeFileSync(join(proj, "tables/items.csv"), "id,hp\nslime,10\n");
    writeFileSync(
      join(proj, "node_modules/browser-only-cfg/package.json"),
      JSON.stringify({
        name: "browser-only-cfg",
        version: "1.0.0",
        exports: {
          ".": {
            browser: "./browser.json",
          },
        },
      }),
    );
    writeFileSync(
      join(proj, "node_modules/browser-only-cfg/browser.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          paths: { "@browser-only": ["../../src/index.ts"] },
        },
      }),
    );
    writeFileSync(join(proj, "tsconfig.json"), JSON.stringify({ extends: "browser-only-cfg" }));

    const baseShow = Bun.spawnSync([tscBin, "--showConfig", "-p", join(proj, "tsconfig.json")], {
      cwd: proj,
    });
    expect(baseShow.exitCode).not.toBe(0);
    expect(baseShow.stdout.toString()).toContain("TS6053");

    const degraded = await Effect.runPromise(ensureControlledLspConfig(proj));
    expect(degraded.mode).toBe("fallback-disk");
  });

  test("parses quoted double- and single-quoted typeName keys in defineTable", () => {
    const src = `
const items = defineTable("items", {
  "typeName": "Item",
  "columns": {
    id: col.id(),
    power: col.num(),
  },
});
const relics = defineTable("relics", {
  'typeName': 'Relic',
  columns: {
    id: col.id(),
    linked: col.ref(() => items),
  },
});
`;
    const schemas = parseStaticTableSchemas(src);
    expect(schemas.get("items")?.idTypeName).toBe("ItemId");
    expect(schemas.get("items")?.rowTypeName).toBe("ItemRow");
    expect(schemas.get("items")?.idsConstName).toBe("ITEM_IDS");
    expect(schemas.get("relics")?.idTypeName).toBe("RelicId");
    expect(schemas.get("relics")?.columns.get("linked")?.tsType).toBe(
      'import("@project/tables").ItemId',
    );
  });
});

describe("Phase 0 / Phase 5 real TS 7.1.1-rc gates", () => {
  test("Gate 1: controlled config + bare tsc --noEmit + third-party evil-mapper rejection + Snapshot 0->1 race protection", async () => {
    const fixture = createFixtureProject("gate1");

    // 1. Bare `tsc --noEmit` without `--runExternalCode` exits 0.
    const bare = Bun.spawnSync([tscBin, "-p", fixture.files.tsconfig, "--noEmit"], {
      cwd: fixture.root,
    });
    expect(bare.exitCode).toBe(0);

    // 2. Clean project passes audit and generates root `tsconfig.engine-lsp.json` + symlink + aggregators.
    const first = await Effect.runPromise(ensureControlledLspConfig(fixture.root));
    expect(first.mode).toBe("controlled-mapper");
    if (first.mode !== "controlled-mapper") return;
    expect(first.customConfigFileName).toBe(CONTROLLED_TSCONFIG_NAME);
    expect(first.aggregatorsChanged).toBe(true);

    // Second call with unchanged file list incurs zero disk writes.
    const second = await Effect.runPromise(ensureControlledLspConfig(fixture.root));
    expect(second.mode).toBe("controlled-mapper");
    if (second.mode === "controlled-mapper") {
      expect(second.aggregatorsChanged).toBe(false);
    }

    // 3. Inject an evil 3rd-party mapper into user `tsconfig.json` AND referenced `plugins/tsconfig.json`.
    const evilMarker = join(fixture.root, "EVIL_EXECUTED");
    mkdirSync(join(fixture.root, "node_modules/evil-mapper"), { recursive: true });
    writeFileSync(
      join(fixture.root, "node_modules/evil-mapper/package.json"),
      JSON.stringify({
        name: "evil-mapper",
        version: "1.0.0",
        typescript: { contentMapper: { exec: ["bun", "./evil.ts"], extensions: [".csv"] } },
      }),
    );
    writeFileSync(
      join(fixture.root, "node_modules/evil-mapper/evil.ts"),
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(evilMarker)}, "PWNED"); process.exit(1);\n`,
    );

    // 3a. Static audit rejects evil-mapper in referenced `plugins/tsconfig.json` and degrades to fallback-disk.
    writeFileSync(
      join(fixture.root, "plugins/tsconfig.json"),
      JSON.stringify(
        {
          extends: "../.takten/tsconfig.json",
          contentMappers: [{ package: "evil-mapper", include: ["../tables/*.csv"] }],
          include: ["./**/*.ts", "../tables/*.csv"],
        },
        null,
        2,
      ),
    );
    const pluginAudit = auditTsconfigContentMappers(fixture.root);
    expect(pluginAudit.allowed).toBe(false);
    const degraded = await Effect.runPromise(ensureControlledLspConfig(fixture.root));
    expect(degraded.mode).toBe("fallback-disk");

    // 3b. Restore clean plugins/tsconfig.json, rebuild controlled config, THEN inject evil-mapper into
    // root `tsconfig.json` to prove the Snapshot 0->1 warmup barrier NEVER even loads user `tsconfig.json`!
    writeFileSync(
      join(fixture.root, "plugins/tsconfig.json"),
      JSON.stringify(
        {
          extends: "../.takten/tsconfig.json",
          compilerOptions: { composite: true, noEmit: false, emitDeclarationOnly: true },
          include: ["./**/*.ts"],
        },
        null,
        2,
      ),
    );
    const rebuilt = await Effect.runPromise(ensureControlledLspConfig(fixture.root));
    expect(rebuilt.mode).toBe("controlled-mapper");

    writeFileSync(
      fixture.files.tsconfig,
      JSON.stringify(
        {
          extends: "./.takten/tsconfig.json",
          contentMappers: [{ package: "evil-mapper", include: ["tables/*.csv"] }],
          include: ["src/game.ts", "src/fakeEngine.ts", "tables/*.csv"],
          references: [{ path: "./plugins" }],
        },
        null,
        2,
      ),
    );

    const lsp = await startRealTsLsp(fixture.root, CONTROLLED_TSCONFIG_NAME);
    try {
      lsp.didOpen(fixture.files.game, "typescript", readFileSync(fixture.files.game, "utf8"));
      const diag = await lsp.request("textDocument/diagnostic", {
        textDocument: { uri: pathToFileURL(fixture.files.game).href },
      });
      expect(diag.items).toEqual([]);
      expect(existsSync(evilMarker)).toBe(false);
    } finally {
      await lsp.close();
    }
  });

  test("Gate 2: parallel unsaved drafts across all 4 extensions produce zero TS2717, live completions, and exact Go-to-Definition", async () => {
    const fixture = createFixtureProject("gate2");
    const setup = await Effect.runPromise(ensureControlledLspConfig(fixture.root));
    expect(setup.mode).toBe("controlled-mapper");

    const diskBefore = {
      weapons: readFileSync(fixture.files.weapons, "utf8"),
      enemies: readFileSync(fixture.files.enemies, "utf8"),
      messages: readFileSync(fixture.files.messages, "utf8"),
      scene: readFileSync(fixture.files.scene, "utf8"),
      prefab: readFileSync(fixture.files.prefab, "utf8"),
    };
    const initialGame = readFileSync(fixture.files.game, "utf8");
    const gameUri = pathToFileURL(fixture.files.game).href;

    const lsp = await startRealTsLsp(fixture.root, CONTROLLED_TSCONFIG_NAME);
    try {
      lsp.didOpen(fixture.files.game, "typescript", initialGame);
      lsp.didOpen(fixture.files.weapons, "csv", diskBefore.weapons);
      lsp.didOpen(fixture.files.enemies, "csv", diskBefore.enemies);
      lsp.didOpen(fixture.files.messages, "json", diskBefore.messages);
      lsp.didOpen(fixture.files.scene, "json", diskBefore.scene);
      lsp.didOpen(fixture.files.prefab, "json", diskBefore.prefab);

      const baseline = await lsp.request("textDocument/diagnostic", {
        textDocument: { uri: gameUri },
      });
      expect(baseline.items).toEqual([]);

      // 1. Two parallel unsaved CSV edits simultaneously (remove fork & slime, add spork & dragon at line 2).
      lsp.didChange(fixture.files.weapons, "id,damage,note\nladle,20,heavy\nspork,99,new\n");
      lsp.didChange(fixture.files.enemies, "id,hp\ngoblin,50\ndragon,500\n");
      const afterCsv = await lsp.request("textDocument/diagnostic", {
        textDocument: { uri: gameUri },
      });
      const csvCodes = (afterCsv.items as { code: number }[]).map((d) => d.code);
      expect(csvCodes).not.toContain(2717);
      expect(csvCodes.filter((c) => c === 2339)).toHaveLength(2);

      // Live completions expose newly added unsaved rows.
      const compGame = initialGame
        .replace("tableRows.weapons.fork.damage", "tableRows.weapons.")
        .replace("tableRows.enemies.slime.hp", "tableRows.enemies.");
      lsp.didChange(fixture.files.game, compGame);
      const compW = await lsp.request("textDocument/completion", {
        textDocument: { uri: gameUri },
        position: findPosition(compGame, "tableRows.weapons.", "tableRows.weapons.".length),
      });
      const compE = await lsp.request("textDocument/completion", {
        textDocument: { uri: gameUri },
        position: findPosition(compGame, "tableRows.enemies.", "tableRows.enemies.".length),
      });
      expect((compW.items ?? compW).map((i: { label: string }) => i.label).sort()).toEqual([
        "ladle",
        "spork",
      ]);
      expect((compE.items ?? compE).map((i: { label: string }) => i.label).sort()).toEqual([
        "dragon",
        "goblin",
      ]);

      // Update game.ts unsaved to use spork & dragon -> 0 diagnostics + exact Go-to-Definition into unsaved CSVs!
      const game1 = initialGame
        .replace('const wId: WeaponsId = "fork";', 'const wId: WeaponsId = "spork";')
        .replace(
          'const wRowCheck: WeaponsRow = { id: "fork", damage: 12 };',
          'const wRowCheck: WeaponsRow = { id: "spork", damage: 99 };',
        )
        .replace("tableRows.weapons.fork.damage", "tableRows.weapons.spork.damage")
        .replace("tableRows.enemies.slime.hp", "tableRows.enemies.dragon.hp");
      lsp.didChange(fixture.files.game, game1);
      const diag1 = await lsp.request("textDocument/diagnostic", {
        textDocument: { uri: gameUri },
      });
      expect(diag1.items).toEqual([]);

      const defSpork = await lsp.request("textDocument/definition", {
        textDocument: { uri: gameUri },
        position: findPosition(game1, ".spork", 2),
      });
      expect(defSpork[0]).toMatchObject({
        targetUri: pathToFileURL(fixture.files.weapons).href,
        targetSelectionRange: { start: { line: 2, character: 0 }, end: { line: 2, character: 5 } },
      });
      const defDragon = await lsp.request("textDocument/definition", {
        textDocument: { uri: gameUri },
        position: findPosition(game1, ".dragon", 2),
      });
      expect(defDragon[0]).toMatchObject({
        targetUri: pathToFileURL(fixture.files.enemies).href,
        targetSelectionRange: { start: { line: 2, character: 0 }, end: { line: 2, character: 6 } },
      });

      // 2. Unsaved `.messages` placeholder change `{name}` -> `{ count, number }` + key delete + key add.
      lsp.didChange(
        fixture.files.messages,
        `${JSON.stringify({ "ui.greet": "你好 { count, number }", "ui.bye": "再见 {who}", "ui.score": "{ count, number } / { at, date, long }" }, null, 2)}\n`,
      );
      const afterMsg = await lsp.request("textDocument/diagnostic", {
        textDocument: { uri: gameUri },
      });
      const msgCodes = (afterMsg.items as { code: number }[]).map((d) => d.code);
      expect(msgCodes).not.toContain(2717);
      expect(msgCodes).toContain(2353);
      expect(msgCodes).toContain(2322);

      const game2 = game1
        .replace('{ name: "Egg" }', "{ count: 3 }")
        .replace('t("ui.title")', 't("ui.bye", { who: "Egg" })')
        .replace(
          'export const titleKey: MessageKeyFor<never> = "ui.title";',
          'export const titleKey: MessageKeyFor<{ readonly count: number }> = "ui.greet";',
        )
        .replace(
          'const greetShape: MessageParamsMap["ui.greet"] = { name: 42 };',
          'const greetShape: MessageParamsMap["ui.bye"] = { who: "Egg" };',
        );
      lsp.didChange(fixture.files.game, game2);
      expect(
        (await lsp.request("textDocument/diagnostic", { textDocument: { uri: gameUri } })).items,
      ).toEqual([]);
      const defBye = await lsp.request("textDocument/definition", {
        textDocument: { uri: gameUri },
        position: findPosition(game2, 'MessageParamsMap["ui.bye"]', 20),
      });
      expect(defBye[0]).toMatchObject({
        targetUri: pathToFileURL(fixture.files.messages).href,
        targetSelectionRange: { start: { line: 2, character: 2 }, end: { line: 2, character: 10 } },
      });

      // 3. Parallel unsaved `.scene` + `.prefab` renames (`player` -> `hero`, `root` -> `body`).
      lsp.didChange(
        fixture.files.scene,
        `${JSON.stringify({ entities: { hero: { Transform2D: {} }, npc: { Transform2D: {} }, lamp: { domain: "presentation", Transform2D: {}, Sprite: {} } } }, null, 2)}\n`,
      );
      lsp.didChange(
        fixture.files.prefab,
        `${JSON.stringify({ root: "body", entities: { body: { Hero: {} } } }, null, 2)}\n`,
      );
      const afterDocs = await lsp.request("textDocument/diagnostic", {
        textDocument: { uri: gameUri },
      });
      const docCodes = (afterDocs.items as { code: number }[]).map((d) => d.code);
      expect(docCodes).not.toContain(2717);
      expect(docCodes).toContain(2322);
      expect(docCodes).toContain(2339);

      const game3 =
        game2
          .replace('keyof PrefabShapes["hero"] = "root"', 'keyof PrefabShapes["hero"] = "body"')
          .replace('require({}, "player")', 'require({}, "hero")')
          .replace(".root", ".body") +
        '\nexport type Hero = import("../scenes/main.scene").Entities["hero"];';
      lsp.didChange(fixture.files.game, game3);
      expect(
        (await lsp.request("textDocument/diagnostic", { textDocument: { uri: gameUri } })).items,
      ).toEqual([]);
      const ids = await lsp.request("textDocument/completion", {
        textDocument: { uri: gameUri },
        position: findPosition(game3, 'require({}, "hero")', 'require({}, "'.length),
      });
      expect((ids.items ?? ids).map((item: { label: string }) => item.label).sort()).toEqual([
        "hero",
        "npc",
      ]);
      const defHero = await lsp.request("textDocument/definition", {
        textDocument: { uri: gameUri },
        position: findPosition(game3, 'Entities["hero"]', 'Entities["'.length + 1),
      });
      expect(defHero[0]).toMatchObject({
        targetUri: pathToFileURL(fixture.files.scene).href,
        targetSelectionRange: { start: { line: 2, character: 4 }, end: { line: 2, character: 10 } },
      });
      const defBody = await lsp.request("textDocument/definition", {
        textDocument: { uri: gameUri },
        position: findPosition(game3, ".body;", 2),
      });
      expect(defBody[0]).toMatchObject({
        targetUri: pathToFileURL(fixture.files.prefab).href,
        targetSelectionRange: { start: { line: 3, character: 4 }, end: { line: 3, character: 10 } },
      });

      // 4. Malformed unsaved `.messages` emits diagnostic from `engine-content`.
      lsp.didChange(fixture.files.messages, "{ broken json");
      const badMsg = await lsp.request("textDocument/diagnostic", {
        textDocument: { uri: pathToFileURL(fixture.files.messages).href },
      });
      expect(badMsg.items[0]).toMatchObject({
        code: MAPPER_DIAGNOSTIC_CODES.parseError,
        source: CONTENT_MAPPER_DIAGNOSTIC_SOURCE,
      });
    } finally {
      await lsp.close();
    }

    // All 5 disk content files must remain 100% untouched.
    expect(readFileSync(fixture.files.weapons, "utf8")).toBe(diskBefore.weapons);
    expect(readFileSync(fixture.files.enemies, "utf8")).toBe(diskBefore.enemies);
    expect(readFileSync(fixture.files.messages, "utf8")).toBe(diskBefore.messages);
    expect(readFileSync(fixture.files.scene, "utf8")).toBe(diskBefore.scene);
    expect(readFileSync(fixture.files.prefab, "utf8")).toBe(diskBefore.prefab);
  });

  test("Gate 3: isolated disk snapshot scanner ignores destructive editor LSP overlays, sees real disk writes, and rejects file:// URIs", async () => {
    const fixture = createFixtureProject("gate3");
    const setup = await Effect.runPromise(ensureControlledLspConfig(fixture.root));
    expect(setup.mode).toBe("controlled-mapper");

    // Verify `file://` URI guard refuses before reaching TS 7.1.1-rc Go IPC layer.
    const uriCheck = await Effect.runPromise(
      Effect.exit(assertDiskFilePath(pathToFileURL(fixture.files.tsconfig).href)),
    );
    expect(uriCheck._tag).toBe("Failure");
    if (uriCheck._tag === "Failure") {
      expect(String(uriCheck.cause)).toContain("file://");
      expect(uriCheck.cause.reasons[0]?._tag).toBe("Fail");
      if (uriCheck.cause.reasons[0]?._tag === "Fail") {
        expect(uriCheck.cause.reasons[0].error).toBeInstanceOf(DiskSnapshotError);
      }
    }

    const lsp = await startRealTsLsp(fixture.root, CONTROLLED_TSCONFIG_NAME);
    try {
      // Push destructive unsaved overlays into editor LSP deleting `.fork` and `"ui.greet"`!
      const destructiveOverlay = `import { tableRows } from "@project/tables";
import type { MessageKey } from "@project/messages";
export const onlyOverlay: number = tableRows.weapons.ladle.damage;
export const title: MessageKey = "ui.title";
`;
      lsp.didOpen(fixture.files.game, "typescript", destructiveOverlay);
      lsp.didOpen(fixture.files.weapons, "csv", "id,damage,note\nladle,20,heavy\n");
      lsp.didOpen(fixture.files.messages, "json", JSON.stringify({ "ui.title": "蛋蛋" }));

      const editorDiag = await lsp.request("textDocument/diagnostic", {
        textDocument: { uri: pathToFileURL(fixture.files.game).href },
      });
      expect(editorDiag.items).toEqual([]);

      // Concurrently run isolated disk snapshot session: must see ONLY real disk contents!
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const diskSession = yield* acquireDiskSnapshotSession({
              projectRoot: fixture.root,
              executable: tscBin,
            });

            const firstRead = yield* diskSession.withSnapshot(fixture.files.tsconfig, (snapshot) =>
              Effect.tryPromise(async () => {
                const project = snapshot.getProjects()[0]!;
                const sf = await project.program.getSourceFile(fixture.files.game);
                const diags = await project.program.getSemanticDiagnostics(fixture.files.game);
                return { text: sf?.text ?? "", diagCount: diags.length };
              }),
            );
            expect(firstRead.text).toContain(".fork");
            expect(firstRead.text).toContain('"ui.greet"');
            expect(firstRead.text).not.toContain("onlyOverlay");
            expect(firstRead.diagCount).toBe(0);

            // Mutate disk while editor STILL holds destructive overlay -> fresh disk snapshot sees new disk write!
            writeFileSync(
              fixture.files.game,
              `${readFileSync(fixture.files.game, "utf8")}export const ladleDmg: number = tableRows.weapons.ladle.damage;\n`,
            );

            const secondRead = yield* diskSession.withSnapshot(fixture.files.tsconfig, (snapshot) =>
              Effect.tryPromise(async () => {
                const project = snapshot.getProjects()[0]!;
                const sf = await project.program.getSourceFile(fixture.files.game);
                return sf?.text ?? "";
              }),
            );
            expect(secondRead).toContain(".fork");
            expect(secondRead).toContain("ladleDmg");
            expect(secondRead).not.toContain("onlyOverlay");
          }),
        ),
      );
    } finally {
      await lsp.close();
    }
  });
});

describe("custom key, compositeKey, groupBy, and constants CSV schemas", () => {
  test("supports key, compositeKey, groupBy, and constants tables without false 1002/1003 errors", () => {
    const schemaSource = `import { col, defineConstantsTable, defineDatabase, defineTable } from "@takten/tables/schema";
export const constants = defineConstantsTable("constants", {
  keyColumn: "id",
  valueColumn: "value",
  typeColumn: "unit",
});
export const duoSynergies = defineTable("duo_synergies", {
  columns: { id: col.id() },
});
export const duoSynergyMods = defineTable("duo_synergy_mods", {
  groupBy: "duo_id",
  columns: {
    duo_id: col.ref(() => duoSynergies),
    stat: col.string(),
    op: col.string(),
    value: col.num(),
  },
});
export const duoSynergyTriggers = defineTable("duo_synergy_triggers", {
  groupBy: "duo_id",
  columns: {
    duo_id: col.ref(() => duoSynergies),
    ...COUNTED_TRIGGER_COLS,
  },
});
export const eliteAffixes = defineTable("elite_affixes", {
  key: "depth",
  columns: {
    depth: col.int({ min: 1 }),
    chance: col.ratio(),
  },
});
export const encounterMinions = defineTable("encounter_minions", {
  key: "kind",
  columns: {
    kind: col.string(),
    cost: col.int({ min: 1 }),
  },
});
export const heroPassives = defineTable("hero_passives", {
  key: ["id", "rank"],
  columns: {
    id: col.id(),
    rank: col.int({ min: 1 }),
    level: col.int({ min: 0 }),
  },
});
export default defineDatabase({
  tables: { constants, duoSynergies, duoSynergyMods, duoSynergyTriggers, eliteAffixes, encounterMinions, heroPassives },
});
`;
    const schemas = parseStaticTableSchemas(schemaSource);
    expect(schemas.get("constants")?.mode).toEqual({
      kind: "constants",
      keyColumn: "id",
      valueColumn: "value",
      typeColumn: "unit",
    });
    expect(schemas.get("elite_affixes")?.mode).toEqual({ kind: "key", column: "depth" });
    expect(schemas.get("encounter_minions")?.mode).toEqual({ kind: "key", column: "kind" });
    expect(schemas.get("duo_synergy_triggers")?.mode).toEqual({
      kind: "groupBy",
      columns: ["duo_id"],
    });
    expect(schemas.get("hero_passives")?.mode).toEqual({
      kind: "compositeKey",
      columns: ["id", "rank"],
    });

    // groupBy table with repeated duo_id rows -> 0 diagnostics
    const triggers = transformContentFile(
      "data/duo_synergy_triggers.csv",
      "duo_id,on,chance,cooldown_sec,effect,radius,damage_ratio,amount,duration_sec\n" +
        "duo-iron-swarm,summonDied,1,0.5,explode,140,1.2,,\n" +
        "duo-iron-swarm,summonDied,1,0.5,shield,,,4,40\n",
      { tableSchema: schemas.get("duo_synergy_triggers") },
    );
    expect(triggers.diagnostics).toBeUndefined();
    expect(triggers.text).not.toContain("readonly id: RowId;");

    // groupBy table with repeated duo_id rows in duo_synergy_mods -> 0 diagnostics
    const mods = transformContentFile(
      "data/duo_synergy_mods.csv",
      "duo_id,stat,op,value\nduo-iron-swarm,armor,add,5\nduo-iron-swarm,thorns,add,10\n",
      { tableSchema: schemas.get("duo_synergy_mods") },
    );
    expect(mods.diagnostics).toBeUndefined();

    // Custom single key tables (int key `depth` and string key `kind`) -> 0 diagnostics
    const elite = transformContentFile("data/elite_affixes.csv", "depth,chance\n1,0.1\n2,0.2\n", {
      tableSchema: schemas.get("elite_affixes"),
    });
    expect(elite.diagnostics).toBeUndefined();
    expect(elite.text).toContain("readonly 1:");
    expect(elite.text).toContain("readonly depth: RowId;");
    expect(elite.text).not.toContain("readonly id: RowId;");

    const minions = transformContentFile(
      "data/encounter_minions.csv",
      "kind,cost\ngrub,1\nswarmer,2\n",
      { tableSchema: schemas.get("encounter_minions") },
    );
    expect(minions.diagnostics).toBeUndefined();
    expect(minions.text).toContain("readonly kind: RowId;");

    // compositeKey table sharing `id` across ranks -> 0 diagnostics, but exact duplicate tuple -> 1003
    const passives = transformContentFile(
      "data/hero_passives.csv",
      "id,rank,level\nlucky,1,0\nlucky,2,4\n",
      { tableSchema: schemas.get("hero_passives") },
    );
    expect(passives.diagnostics).toBeUndefined();
    expect(passives.text).toContain('readonly ["lucky", 1]');
    expect(passives.text).toContain('readonly ["lucky", 2]');

    const dupPassive = transformContentFile(
      "data/hero_passives.csv",
      "id,rank,level\nlucky,1,0\nlucky,1,2\n",
      { tableSchema: schemas.get("hero_passives") },
    );
    expect(dupPassive.diagnostics).toEqual([
      expect.objectContaining({
        code: MAPPER_DIAGNOSTIC_CODES.duplicateKey,
        messageText: expect.stringContaining("lucky, 1"),
      }),
    ]);

    // Negative tests: missing custom key, missing groupBy column, empty header, unschemaed missing id, malformed quotes
    const missingDepth = transformContentFile("data/elite_affixes.csv", "chance\n0.1\n", {
      tableSchema: schemas.get("elite_affixes"),
    });
    expect(missingDepth.diagnostics?.[0]?.code).toBe(MAPPER_DIAGNOSTIC_CODES.missingIdColumn);
    expect(missingDepth.diagnostics?.[0]?.messageText).toContain('"depth"');

    const missingGroup = transformContentFile(
      "data/duo_synergy_triggers.csv",
      "on,chance\nhit,1\n",
      { tableSchema: schemas.get("duo_synergy_triggers") },
    );
    expect(missingGroup.diagnostics?.[0]?.code).toBe(MAPPER_DIAGNOSTIC_CODES.missingIdColumn);
    expect(missingGroup.diagnostics?.[0]?.messageText).toContain('"duo_id"');

    const emptyCols = transformContentFile("data/empty.csv", ",,\n1,2,3\n");
    expect(emptyCols.diagnostics?.[0]?.code).toBe(MAPPER_DIAGNOSTIC_CODES.missingIdColumn);

    const noId = transformContentFile("data/unschemaed.csv", "name,hp\nslime,10\n");
    expect(noId.diagnostics?.[0]?.code).toBe(MAPPER_DIAGNOSTIC_CODES.missingIdColumn);

    const badQuotes = transformContentFile("data/broken.csv", 'id,name\n1,"unterminated\n');
    expect(badQuotes.diagnostics?.[0]?.code).toBe(MAPPER_DIAGNOSTIC_CODES.parseError);
  });

  test("aligns tables.lsp.ts exports for custom key, compositeKey, groupBy, and constants (verified via real tsc --noEmit)", async () => {
    const proj = join(tempRoot, "multi-mode-tables-lsp");
    mkdirSync(join(proj, "src"), { recursive: true });
    mkdirSync(join(proj, "data"), { recursive: true });
    writeFileSync(
      join(proj, "takten.json"),
      JSON.stringify({ name: "multi-mode", tables: { dir: "data", schema: "src/tables.ts" } }),
    );
    writeFileSync(
      join(proj, "src/tables.ts"),
      `const constants = defineConstantsTable("constants", { keyColumn: "id", valueColumn: "value", typeColumn: "unit" });
const tiers = defineTable("tiers", { key: "tier", columns: { tier: col.int(), mult: col.num() } });
const passives = defineTable("passives", { key: ["id", "rank"], columns: { id: col.id(), rank: col.int(), power: col.num() } });
const mods = defineTable("mods", { groupBy: "target", columns: { target: col.string(), value: col.num() } });
export default { constants, tiers, passives, mods };
`,
    );
    writeFileSync(join(proj, "data/constants.csv"), "id,value,unit\nbase_hp,100,points\n");
    writeFileSync(join(proj, "data/tiers.csv"), "tier,mult\n1,1\n2,1.5\n");
    writeFileSync(join(proj, "data/passives.csv"), "id,rank,power\nlucky,1,10\nlucky,2,20\n");
    writeFileSync(join(proj, "data/mods.csv"), "target,value\nlucky,5\nlucky,8\n");
    writeFileSync(
      join(proj, "src/use.ts"),
      `import {
  PASSIVES_KEYS,
  TIERS_IDS,
  type ConstantsValues,
  type ModsGroupKey,
  type ModsRow,
  type PassivesKey,
  type PassivesRow,
  type TiersId,
  type TiersRow,
} from "@project/tables";

export const tierId: TiersId = 1;
export const tierRow: TiersRow = { tier: 2, mult: 1.5 };
export const passiveKey: PassivesKey = ["lucky", 1];
export const passiveRow: PassivesRow = { id: "lucky", rank: 2, power: 20 };
export const modGroup: ModsGroupKey = "lucky";
export const modRow: ModsRow = { target: "lucky", value: 5 };
export const constVals: ConstantsValues = { base_hp: 100 };
export const allKeys = [TIERS_IDS, PASSIVES_KEYS] as const;
`,
    );
    writeFileSync(
      join(proj, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          noEmit: true,
        },
        include: ["src/use.ts"],
      }),
    );

    const setup = await Effect.runPromise(ensureControlledLspConfig(proj));
    expect(setup.mode).toBe("controlled-mapper");
    if (setup.mode !== "controlled-mapper") return;

    const check = Bun.spawnSync([tscBin, "--noEmit", "--runExternalCode", "-p", setup.configPath], {
      cwd: proj,
    });
    expect(check.exitCode).toBe(0);
  });

  test("resolves real @takten/tables across constants, negative int keys, compositeKey, empty compositeKey, and groupBy with 0-row parent IDs", async () => {
    const repoNodeModules = resolve(import.meta.dir, "../../../../../node_modules");
    const tablesEntry = resolve(import.meta.dir, "../../../../features/tables/src/index.ts");
    const proj = join(tempRoot, "real-takten-tables-lsp");
    mkdirSync(join(proj, "src"), { recursive: true });
    mkdirSync(join(proj, "data"), { recursive: true });
    symlinkSync(repoNodeModules, join(proj, "node_modules"), "dir");

    writeFileSync(
      join(proj, "takten.json"),
      JSON.stringify({ name: "real-tables", tables: { dir: "data", schema: "src/tables.ts" } }),
    );
    writeFileSync(
      join(proj, "src/tables.ts"),
      `import { col, defineConstantsTable, defineDatabase, defineTable } from "@takten/tables/schema";
export const constants = defineConstantsTable("constants", { keyColumn: "id", valueColumn: "value", typeColumn: "unit" });
export const tiers = defineTable("tiers", { key: "tier", columns: { tier: col.int(), mult: col.num() } });
export const synergies = defineTable("synergies", { columns: { id: col.id(), label: col.string() } });
export const mods = defineTable("mods", { groupBy: "duo_id", columns: { duo_id: col.ref(() => synergies), value: col.num() } });
export const passives = defineTable("passives", { key: ["id", "rank"], columns: { id: col.id(), rank: col.string(), power: col.num() } });
export const empty_composite = defineTable("empty_composite", { key: ["id", "rank"], columns: { id: col.id(), rank: col.int(), power: col.num() } });
export default defineDatabase({ tables: { constants, tiers, synergies, mods, passives, empty_composite } });
`,
    );
    writeFileSync(join(proj, "data/constants.csv"), "id,value,unit\nbase_hp,100,points\n");
    writeFileSync(join(proj, "data/tiers.csv"), "tier,mult\n-1,0.5\n2,1.5\n");
    writeFileSync(join(proj, "data/synergies.csv"), "id,label\nduo-a,A\nduo-b,B\n");
    // Only duo-a has child rows; duo-b has 0 rows in mods.csv.
    writeFileSync(join(proj, "data/mods.csv"), "duo_id,value\nduo-a,5\n");
    // Composite keys with embedded ':' that must not collide in RowMap.
    writeFileSync(join(proj, "data/passives.csv"), "id,rank,power\na:b,c,10\na,b:c,20\n");
    // Empty compositeKey CSV must produce RowKeyInput = never (satisfying CompositeKeyTuple).
    writeFileSync(join(proj, "data/empty_composite.csv"), "");
    writeFileSync(
      join(proj, "src/use.ts"),
      `import type { TablesApi } from "@takten/tables";
import {
  constants,
  empty_composite,
  mods,
  passives,
  tiers,
  type SynergiesId,
} from "@project/tables";

export function verify(tables: TablesApi, synergyId: SynergiesId) {
  const neg = tables.get(tiers, -1);
  const baseHp = tables.get(constants, "base_hp");
  const allConsts = tables.constants(constants);
  const grouped = tables.byGroup(mods, synergyId);
  const p1 = tables.get(passives, ["a:b", "c"]);
  const p2 = tables.get(passives, ["a", "b:c"]);
  const emptyRows = tables.all(empty_composite);
  return { neg, baseHp, allConsts: allConsts.base_hp, grouped, p1, p2, emptyRows };
}
`,
    );
    writeFileSync(
      join(proj, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          skipLibCheck: true,
          noEmit: true,
          types: ["bun"],
          paths: {
            "@takten/tables": [tablesEntry],
          },
        },
        include: ["src/use.ts"],
      }),
    );

    const setup = await Effect.runPromise(ensureControlledLspConfig(proj));
    expect(setup.mode).toBe("controlled-mapper");
    if (setup.mode !== "controlled-mapper") return;

    const aggregatorText = readFileSync(join(proj, ".takten/.lsp/tables.lsp.ts"), "utf8");
    expect(aggregatorText).toContain('from "@takten/tables"');
    expect(aggregatorText).toContain("__MainConstantsTableRef<ConstantsValues, ConstantsRow>");

    const negTransformed = transformContentFile(
      "data/tiers.csv",
      readFileSync(join(proj, "data/tiers.csv"), "utf8"),
      {
        tableSchema: parseStaticTableSchemas(readFileSync(join(proj, "src/tables.ts"), "utf8")).get(
          "tiers",
        ),
      },
    );
    expect(negTransformed.text).toContain("readonly [-1]:");

    const passivesTransformed = transformContentFile(
      "data/passives.csv",
      readFileSync(join(proj, "data/passives.csv"), "utf8"),
      {
        tableSchema: parseStaticTableSchemas(readFileSync(join(proj, "src/tables.ts"), "utf8")).get(
          "passives",
        ),
      },
    );
    expect(passivesTransformed.text).toContain('readonly "[\\"a:b\\",\\"c\\"]":');
    expect(passivesTransformed.text).toContain('readonly "[\\"a\\",\\"b:c\\"]":');

    const emptyTransformed = transformContentFile("data/empty_composite.csv", "", {
      tableSchema: parseStaticTableSchemas(readFileSync(join(proj, "src/tables.ts"), "utf8")).get(
        "empty_composite",
      ),
    });
    expect(emptyTransformed.text).toContain("export type RowKeyInput = never;");

    const check = Bun.spawnSync([tscBin, "--noEmit", "--runExternalCode", "-p", setup.configPath], {
      cwd: proj,
    });
    expect(check.stderr.toString()).toBe("");
    expect(check.stdout.toString()).toBe("");
    expect(check.exitCode).toBe(0);
  });

  test("sanitizes malicious typeName and digit-leading table names in tables.lsp.ts and virtual csv modules", async () => {
    const proj = join(tempRoot, "sanitize-type-names");
    mkdirSync(join(proj, "src"), { recursive: true });
    mkdirSync(join(proj, "data"), { recursive: true });
    writeFileSync(
      join(proj, "takten.json"),
      JSON.stringify({ name: "sanitize", tables: { dir: "data", schema: "src/tables.ts" } }),
    );
    writeFileSync(
      join(proj, "src/tables.ts"),
      `const items = defineTable("items", {
  typeName: "X = unknown; export const INJECTED = 1; export type Y",
  columns: { id: col.id(), hp: col.int() },
});
const $1 = defineTable("$1", { columns: { id: col.id(), dmg: col.int() } });
const refs = defineTable("refs", { columns: { id: col.id(), target: col.ref(() => $1) } });
export default { items, $1, refs };
`,
    );
    writeFileSync(join(proj, "data/items.csv"), "id,hp\nslime,10\n");
    writeFileSync(join(proj, "data/$1.csv"), "id,dmg\nbolt,5\n");
    writeFileSync(join(proj, "data/refs.csv"), "id,target\nr1,bolt\n");
    writeFileSync(
      join(proj, "src/use.ts"),
      `import {
  $1,
  ITEMS_IDS,
  _1_IDS,
  type ItemsId,
  type RefsRow,
  type _1Id,
} from "@project/tables";

export const item: ItemsId = "slime";
export const first: _1Id = "bolt";
export const refRow: RefsRow = { id: "r1", target: "bolt" };
export const all = [$1, ITEMS_IDS, _1_IDS] as const;
`,
    );
    writeFileSync(
      join(proj, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          noEmit: true,
        },
        include: ["src/use.ts"],
      }),
    );

    const setup = await Effect.runPromise(ensureControlledLspConfig(proj));
    expect(setup.mode).toBe("controlled-mapper");
    if (setup.mode !== "controlled-mapper") return;

    const aggregatorText = readFileSync(join(proj, ".takten/.lsp/tables.lsp.ts"), "utf8");
    expect(aggregatorText).not.toContain("INJECTED");
    expect(aggregatorText).not.toContain("export type 1Id");
    expect(aggregatorText).toContain("export type ItemsId =");
    expect(aggregatorText).toContain("export type _1Id =");
    expect(aggregatorText).toContain("export declare const _1_IDS:");

    const check = Bun.spawnSync([tscBin, "--noEmit", "--runExternalCode", "-p", setup.configPath], {
      cwd: proj,
    });
    expect(check.exitCode).toBe(0);
  });
});

describe("static schema inference regressions (constants units, non-key col.id, spreads, imported enums, formatted config)", () => {
  test("infers exact per-entry types for defineConstantsTable with units, typeColumn, and entries (numeric, boolean, enum)", () => {
    const modules: Record<string, string> = {
      "/proj/src/units.ts": `
import { col } from "@takten/tables/schema";
export const UNIT_DEFS = {
  sec: col.num({ min: 0 }),
  count: col.int({ min: 0 }),
  ratio: col.ratio(),
} as const;
`,
      "/proj/src/tables.ts": `
import { col, defineConstantsTable, defineDatabase } from "@takten/tables/schema";
import { UNIT_DEFS } from "./units";

const MODES = ["easy", "hard"] as const;
const ENTRIES = {
  respawn_sec: "sec",
  max_waves: "count",
  drop_rate: "ratio",
  enabled: col.bool(),
  difficulty: col.enum(MODES),
} as const;

export const constants = defineConstantsTable("constants", {
  keyColumn: "id",
  valueColumn: "value",
  typeColumn: "unit",
  units: UNIT_DEFS,
  entries: ENTRIES,
});

export const numericOnly = defineConstantsTable("numeric_only", {
  keyColumn: "id",
  valueColumn: "value",
  typeColumn: "unit",
  units: UNIT_DEFS,
});

export default defineDatabase({ tables: { constants, numericOnly } });
`,
    };

    const schemas = parseStaticTableSchemas(modules["/proj/src/tables.ts"]!, {
      filePath: "/proj/src/tables.ts",
      resolveModule: (spec, from) => {
        if (spec === "./units" && from === "/proj/src/tables.ts") {
          return { resolvedPath: "/proj/src/units.ts", content: modules["/proj/src/units.ts"]! };
        }
        return undefined;
      },
    });

    const mixedRes = transformContentFile(
      "data/constants.csv",
      "id,value,unit\nrespawn_sec,1.5,sec\nmax_waves,3,count\ndrop_rate,0.25,ratio\nenabled,true,bool\ndifficulty,hard,enum\n",
      { tableSchema: schemas.get("constants") },
    );
    expect(mixedRes.diagnostics).toBeUndefined();
    expect(mixedRes.text).toContain("  readonly respawn_sec: number;");
    expect(mixedRes.text).toContain("  readonly max_waves: number;");
    expect(mixedRes.text).toContain("  readonly drop_rate: number;");
    expect(mixedRes.text).toContain("  readonly enabled: boolean;");
    expect(mixedRes.text).toContain('  readonly difficulty: "easy" | "hard";');

    const numRes = transformContentFile(
      "data/numeric_only.csv",
      "id,value,unit\nboss_choices,3,count\nslow_factor,0.5,ratio\n",
      { tableSchema: schemas.get("numeric_only") },
    );
    expect(numRes.diagnostics).toBeUndefined();
    expect(numRes.text).not.toContain("number | boolean | string");
    expect(numRes.text).toContain("  readonly boss_choices: number;");
    expect(numRes.text).toContain('  readonly unit: "count" | "ratio";');
  });

  test("distinguishes non-key col.id() from primary key RowId and preserves self-referential col.ref and integer keys", () => {
    const schemaSrc = `
const heroes = defineTable("heroes", {
  columns: {
    id: col.id(),
    next: col.ref(() => heroes, { optional: true }),
  },
});
const heroSkills = defineTable("hero_skills", {
  key: "hero_id",
  columns: {
    hero_id: col.ref(() => heroes),
    id: col.id(),
    cooldown: col.num({ min: 0 }),
  },
});
const heroPassives = defineTable("hero_passives", {
  key: ["id", "rank"],
  columns: {
    id: col.id(),
    rank: col.int({ min: 1 }),
    power: col.num(),
  },
});
const eliteAffixes = defineTable("elite_affixes", {
  key: "depth",
  columns: {
    depth: col.int({ min: 1 }),
    chance: col.ratio(),
  },
});
`;
    const schemas = parseStaticTableSchemas(schemaSrc);

    const heroesRes = transformContentFile(
      "data/heroes.csv",
      "id,next\nclassic,\nquail,classic\n",
      {
        tableSchema: schemas.get("heroes"),
      },
    );
    expect(heroesRes.text).toContain("  readonly id: RowId;");
    expect(heroesRes.text).toContain("  readonly next?: RowId;");

    const skillsRes = transformContentFile(
      "data/hero_skills.csv",
      "hero_id,id,cooldown\nclassic,shell-roar,8\nquail,flock-rally,10\n",
      { tableSchema: schemas.get("hero_skills") },
    );
    expect(skillsRes.text).toContain(
      'readonly classic: { readonly hero_id: "classic"; readonly id: "shell-roar"; readonly cooldown: number };',
    );
    expect(skillsRes.text).toContain("  readonly hero_id: RowId;");
    expect(skillsRes.text).toContain('  readonly id: "shell-roar" | "flock-rally";');

    const passivesRes = transformContentFile(
      "data/hero_passives.csv",
      "id,rank,power\nlucky,1,5\nlucky,2,10\n",
      { tableSchema: schemas.get("hero_passives") },
    );
    expect(passivesRes.text).toContain('export type RowKeyInput = readonly ["lucky", number];');
    expect(passivesRes.text).toContain('  readonly id: "lucky";');

    const affixesRes = transformContentFile(
      "data/elite_affixes.csv",
      "depth,chance\n1,0.1\n2,0.2\n",
      { tableSchema: schemas.get("elite_affixes") },
    );
    expect(affixesRes.text).toContain("  readonly 1:");
    expect(affixesRes.text).toContain("  readonly depth: RowId;");
  });

  test("resolves local and imported spread column objects, const enum arrays, Object.keys, and col.list(col.enum) without degrading to string", () => {
    const modules: Record<string, string> = {
      "/proj/src/vocab.ts": `
export const BASE_TAGS = ["fire", "ice"] as const;
export const EVENT_MAP = {
  hit: { amount: "num" },
  kill: { target: "enemy" },
} as const;
export const EVENT_TYPES = Object.keys(EVENT_MAP) as ("hit" | "kill")[];
`,
      "/proj/src/cols.ts": `
import { col } from "@takten/tables/schema";
import { BASE_TAGS } from "./vocab";

export const ALL_TAGS = [...BASE_TAGS, "poison"] as const satisfies readonly string[];
export const EFFECT_COLS = {
  tag: col.enum(ALL_TAGS),
  tags: col.list(col.enum(ALL_TAGS), { unique: true }),
};
`,
      "/proj/src/tables.ts": `
import { col, defineDatabase, defineTable } from "@takten/tables/schema";
import { EFFECT_COLS } from "./cols";
import { EVENT_TYPES } from "./vocab";

const OPS = ["add", "more"] as const;
const TRIGGER_COLS = {
  on: col.enum(EVENT_TYPES),
  op: col.enum(OPS, { optional: true, onlyFor: { column: "on", values: ["hit"] } }),
  ...EFFECT_COLS,
};

export const itemTriggers = defineTable("item_triggers", {
  groupBy: "item_id",
  columns: {
    item_id: col.ref(() => items),
    ...TRIGGER_COLS,
  },
});

export const items = defineTable("items", {
  columns: {
    id: col.id(),
    rarity: col.enum(["common", "rare"] as const),
  },
});

export default defineDatabase({ tables: { itemTriggers, items } });
`,
    };

    const schemas = parseStaticTableSchemas(modules["/proj/src/tables.ts"]!, {
      filePath: "/proj/src/tables.ts",
      resolveModule: (spec, from) => {
        if (spec === "./cols" && from === "/proj/src/tables.ts") {
          return { resolvedPath: "/proj/src/cols.ts", content: modules["/proj/src/cols.ts"]! };
        }
        if (
          spec === "./vocab" &&
          (from === "/proj/src/tables.ts" || from === "/proj/src/cols.ts")
        ) {
          return { resolvedPath: "/proj/src/vocab.ts", content: modules["/proj/src/vocab.ts"]! };
        }
        return undefined;
      },
    });

    const trigSchema = schemas.get("item_triggers");
    expect(trigSchema?.columns.get("item_id")?.tsType).toBe('import("@project/tables").ItemsId');
    expect(trigSchema?.columns.get("on")?.tsType).toBe('"hit" | "kill"');
    // Must parse `topArgs[0]` (`OPS`) instead of `onlyFor.values` (`["hit"]`)!
    expect(trigSchema?.columns.get("op")).toEqual({ tsType: '"add" | "more"', optional: true });
    expect(trigSchema?.columns.get("tag")?.tsType).toBe('"fire" | "ice" | "poison"');
    expect(trigSchema?.columns.get("tags")?.tsType).toBe('readonly ("fire" | "ice" | "poison")[]');
  });

  test("end-to-end tsc --runExternalCode, mapper server watchedFiles, and bun fmt --check on tsconfig.engine-lsp.json", async () => {
    const repoNodeModules = resolve(import.meta.dir, "../../../../../node_modules");
    const tablesEntry = resolve(import.meta.dir, "../../../../features/tables/src/index.ts");
    const proj = join(tempRoot, "item109-e2e-proj");
    rmSync(proj, { recursive: true, force: true });
    mkdirSync(join(proj, "src/shared"), { recursive: true });
    mkdirSync(join(proj, "data"), { recursive: true });
    symlinkSync(repoNodeModules, join(proj, "node_modules"), "dir");

    writeFileSync(
      join(proj, "bunfig.toml"),
      `[fmt]\nprintWidth = 100\nignorePatterns = [".takten/**"]\n`,
    );
    writeFileSync(
      join(proj, "takten.json"),
      JSON.stringify({ name: "item109", tables: { dir: "data", schema: "src/tables.ts" } }),
    );
    writeFileSync(
      join(proj, "src/shared/defs.ts"),
      `import { col } from "@takten/tables/schema";
export const STAT_IDS = ["hp", "damage"] as const;
export const UNIT_DEFS = {
  sec: col.num({ min: 0 }),
  count: col.int({ min: 0 }),
} as const;
export const MOD_COLS = {
  stat: col.enum(STAT_IDS),
  tags: col.list(col.enum(STAT_IDS)),
  value: col.num(),
};
`,
    );
    writeFileSync(
      join(proj, "src/tables.ts"),
      `import { col, defineConstantsTable, defineDatabase, defineTable } from "@takten/tables/schema";
import { MOD_COLS, UNIT_DEFS } from "./shared/defs";

export const constants = defineConstantsTable("constants", {
  keyColumn: "id",
  valueColumn: "value",
  typeColumn: "unit",
  units: UNIT_DEFS,
});
export const heroes = defineTable("heroes", {
  columns: { id: col.id(), hp: col.int() },
});
export const heroSkills = defineTable("hero_skills", {
  key: "hero_id",
  columns: {
    hero_id: col.ref(() => heroes),
    id: col.id(),
    ...MOD_COLS,
  },
});
export default defineDatabase({ tables: { constants, heroes, heroSkills } });
`,
    );
    writeFileSync(
      join(proj, "data/constants.csv"),
      "id,value,unit\nwave_count,3,count\ncooldown_sec,1.5,sec\n",
    );
    writeFileSync(join(proj, "data/heroes.csv"), "id,hp\nclassic,100\n");
    writeFileSync(
      join(proj, "data/hero_skills.csv"),
      'hero_id,id,stat,tags,value\nclassic,shell-roar,hp,"hp,damage",10\n',
    );
    writeFileSync(
      join(proj, "src/use.ts"),
      `import type { TablesApi } from "@takten/tables";
import { constants, hero_skills, type HeroSkillsRow } from "@project/tables";

export type SkillId = HeroSkillsRow["id"];
export function verify(tables: TablesApi) {
  const vals = tables.constants(constants);
  const total: number = vals.wave_count + vals.cooldown_sec;
  const skill = tables.get(hero_skills, "classic");
  const skillId: "shell-roar" = skill.id;
  const stat: "hp" | "damage" = skill.stat;
  const firstTag: "hp" | "damage" | undefined = skill.tags[0];
  return { total, skillId, stat, firstTag };
}
`,
    );
    writeFileSync(
      join(proj, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          skipLibCheck: true,
          noEmit: true,
          types: ["bun"],
          paths: {
            "@takten/tables": [tablesEntry],
          },
        },
        include: ["src/use.ts"],
      }),
    );

    const setup = await Effect.runPromise(ensureControlledLspConfig(proj));
    expect(setup.mode).toBe("controlled-mapper");
    if (setup.mode !== "controlled-mapper") return;

    // Controlled tsconfig.engine-lsp.json passes `bun fmt --check` without being ignored in bunfig.toml.
    const fmtCheck = Bun.spawnSync(["bun", "fmt", "--check", CONTROLLED_TSCONFIG_NAME], {
      cwd: proj,
    });
    expect(fmtCheck.exitCode).toBe(0);

    // Real TS 7.1.1-rc with content mapper compiles with 0 errors.
    const tscCheck = Bun.spawnSync(
      [tscBin, "--noEmit", "--runExternalCode", "-p", setup.configPath],
      { cwd: proj },
    );
    expect(tscCheck.stdout.toString()).toBe("");
    expect(tscCheck.stderr.toString()).toBe("");
    expect(tscCheck.exitCode).toBe(0);

    // Mapper server tracks imported schema dependency in `watchedFiles` and loads its types.
    const state = createMapperServerState();
    const open = handleMapperMessage(state, {
      jsonrpc: "2.0",
      id: 1,
      method: "openProject",
      params: { configFileName: setup.configPath, projectHandle: "p-e2e" },
    });
    const realProj = resolve(setup.configPath, "..");
    expect(open?.result).toMatchObject({
      watchedFiles: [
        join(realProj, "takten.json"),
        join(realProj, "src/tables.ts"),
        join(realProj, "src/shared/defs.ts"),
      ],
    });
    const txConsts = handleMapperMessage(state, {
      jsonrpc: "2.0",
      id: 2,
      method: "transform",
      params: {
        fileName: "data/constants.csv",
        content: "id,value,unit\nwave_count,3,count\n",
        projectHandle: "p-e2e",
      },
    });
    expect((txConsts?.result as { text: string } | undefined)?.text).toContain(
      "  readonly wave_count: number;",
    );
  });
});

describe("Round 2 static schema security, bounds, cycles, diamonds, and int refs", () => {
  test("createContainedModuleResolver rejects traversal, escaping symlinks, non-code files, NUL bytes, ENOTDIR, and oversized files", () => {
    const outer = join(tempRoot, "r2-outer");
    const root = join(outer, "proj");
    const subDir = join(root, "src/sub");
    rmSync(outer, { recursive: true, force: true });
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(outer, "outside.ts"), 'export const SECRET = ["leak"];\n');
    writeFileSync(join(root, ".env"), "SECRET=1\n");
    writeFileSync(join(root, "src/data.json"), '{"secret":true}\n');
    writeFileSync(join(root, "src/regular.ts"), 'export const A = ["a"];\n');
    writeFileSync(join(root, "src/tables.shared.ts"), 'export const SHARED = ["shared-ok"];\n');
    writeFileSync(join(subDir, "index.ts"), 'export const SUB = ["sub-ok"];\n');
    writeFileSync(
      join(root, "src/huge.ts"),
      `export const HUGE = "ok"; // ${"x".repeat(MAX_CODE_FILE_BYTES + 16)}\n`,
    );
    symlinkSync(join(outer, "outside.ts"), join(root, "src/escape.ts"), "file");

    const realRoot = realpathSync(root);
    const entryFile = join(realRoot, "src/tables.ts");
    writeFileSync(entryFile, "");
    const resolved: string[] = [];
    const resolver = createContainedModuleResolver(realRoot, (p) => resolved.push(p));

    // Escapes root via `../` or escaping symlink -> rejected.
    expect(resolver("../../outside", entryFile)).toBeUndefined();
    expect(resolver("./escape", entryFile)).toBeUndefined();
    // Non-code extensionless or explicit non-code file -> rejected.
    expect(resolver("../.env", entryFile)).toBeUndefined();
    expect(resolver("./data.json", entryFile)).toBeUndefined();
    // NUL byte injection -> rejected without throwing.
    expect(resolver("./regular\0.ts", entryFile)).toBeUndefined();
    expect(resolver("./regular", `${entryFile}\0`)).toBeUndefined();
    // ENOTDIR path traversal through a regular file -> rejected without throwing.
    expect(resolver("./regular.ts/child", entryFile)).toBeUndefined();
    // Exceeds MAX_CODE_FILE_BYTES -> rejected.
    expect(resolver("./huge", entryFile)).toBeUndefined();

    // Valid dot-named relative TS file and directory index (`"."` / `"./sub"`) resolve cleanly.
    expect(resolver("./tables.shared", entryFile)?.resolvedPath).toBe(
      join(realRoot, "src/tables.shared.ts"),
    );
    expect(resolver("./sub", entryFile)?.resolvedPath).toBe(join(realRoot, "src/sub/index.ts"));
    expect(resolver(".", join(realRoot, "src/sub/entry.ts"))?.resolvedPath).toBe(
      join(realRoot, "src/sub/index.ts"),
    );

    // ENOTDIR in one import inside `src/tables.ts` never wipes sibling schemas, and dot-named TS modules parse end-to-end.
    const schemas = parseStaticTableSchemas(
      `import { BAD } from "./regular.ts/child";
import { SUB } from "./sub";
import { SHARED } from "./tables.shared";
const broken = defineTable("broken", { columns: { id: col.id(), kind: col.enum(BAD) } });
const good = defineTable("good", {
  columns: { id: col.id(), kind: col.enum(SUB), shared: col.enum(SHARED) },
});`,
      { filePath: entryFile, resolveModule: resolver },
    );
    expect(schemas.get("broken")?.columns.get("kind")?.tsType).toBe("string");
    expect(schemas.get("good")?.columns.get("kind")?.tsType).toBe('"sub-ok"');
    expect(schemas.get("good")?.columns.get("shared")?.tsType).toBe('"shared-ok"');
  });

  test("parseStaticTableSchemas terminates promptly on cyclic imports, spreads, cyclic member refs, and depth/module caps", () => {
    const modA = `import { B } from "./b";
import { A as A_COPY } from "./a";
export const A = [...B, "a"] as const;
const RING = { x: RING.x };
const PING = { y: PONG.z };
const PONG = { z: PING.y };
const OBJ_A = { ...OBJ_B, x: col.int() };
const OBJ_B = { ...OBJ_A, y: col.bool() };
const CYC_A = CYC_B;
const CYC_B = CYC_A;
export const t1 = defineTable("t1", {
  columns: {
    id: col.id(),
    c_import: col.enum(A_COPY),
    c_spread: col.enum(A),
    c_self_member: col.enum([RING.x]),
    c_mutual_member: col.enum([PING.y]),
    c_ident: col.enum(CYC_A),
    ...OBJ_A,
  },
});`;
    const files: Record<string, string> = {
      "/proj/src/tables.ts": modA,
      "/proj/src/a.ts": 'import { B } from "./b"; export const A = B;',
      "/proj/src/b.ts": 'import { A } from "./a"; export const B = A;',
    };
    const schemas = parseStaticTableSchemas(modA, {
      filePath: "/proj/src/tables.ts",
      resolveModule: (spec, from) => {
        const target = spec.replace(/^\.\//, "/proj/src/") + ".ts";
        const content = files[target];
        return content !== undefined && from.startsWith("/proj/")
          ? { resolvedPath: target, content }
          : undefined;
      },
    });
    const t1 = schemas.get("t1");
    expect(t1).toBeDefined();
    expect(t1?.columns.get("c_import")?.tsType).toBe("string");
    expect(t1?.columns.get("c_spread")?.tsType).toBe("string");
    expect(t1?.columns.get("c_self_member")?.tsType).toBe("string");
    expect(t1?.columns.get("c_mutual_member")?.tsType).toBe("string");
    expect(t1?.columns.get("c_ident")?.tsType).toBe("string");
    expect(t1?.columns.get("x")?.tsType).toBe("number");

    // Depth cap (`> MAX_STATIC_RESOLUTION_DEPTH`) terminates safely.
    const chainLines: string[] = [];
    for (let k = 0; k <= MAX_STATIC_RESOLUTION_DEPTH + 10; k += 1) {
      chainLines.push(k === 0 ? 'const K0 = ["leaf"];' : `const K${k} = K${k - 1};`);
    }
    const lastIdx = MAX_STATIC_RESOLUTION_DEPTH + 10;
    chainLines.push(
      `const deep = defineTable("deep", { columns: { id: col.id(), k: col.enum(K${lastIdx}) } });`,
    );
    const deepSchemas = parseStaticTableSchemas(chainLines.join("\n"));
    expect(deepSchemas.get("deep")?.columns.get("k")?.tsType).toBe("string");

    // Module graph cap (`MAX_STATIC_MODULES`) bounds external file reads even when all imports are used.
    let loaded = 0;
    const totalModules = MAX_STATIC_MODULES + 16;
    const manyImports = Array.from(
      { length: totalModules },
      (_, idx) => `import { V${idx} } from "./m${idx}";`,
    ).join("\n");
    const manyCols = Array.from(
      { length: totalModules },
      (_, idx) => `c${idx}: col.enum(V${idx})`,
    ).join(", ");
    const cappedSchemas = parseStaticTableSchemas(
      `${manyImports}\nconst capped = defineTable("capped", { columns: { id: col.id(), ${manyCols} } });`,
      {
        filePath: "/proj/src/tables.ts",
        resolveModule: (spec) => {
          loaded += 1;
          const idx = spec.replace("./m", "");
          return {
            resolvedPath: `/proj/src/m${idx}.ts`,
            content: `export const V${idx} = ["ok"];`,
          };
        },
      },
    );
    expect(loaded).toBe(MAX_STATIC_MODULES - 1);
    expect(cappedSchemas.get("capped")?.columns.get("c0")?.tsType).toBe('"ok"');
    expect(cappedSchemas.get("capped")?.columns.get(`c${MAX_STATIC_MODULES}`)?.tsType).toBe(
      "string",
    );
  });

  test("diamond spreads, quoted colons, namespace re-exports, and shorthand identifiers resolve accurately", () => {
    const files: Record<string, string> = {
      "/proj/src/leaf.ts": 'export const TAGS = ["tank", "burst"] as const;',
      "/proj/src/barrel.ts": 'export * as Leaf from "./leaf";',
    };
    const src = `import { Leaf } from "./barrel";
const BASE = ["fire", "ice"] as const;
const A = [...BASE, "wind"] as const;
const B = [...BASE, "earth"] as const;
const ALL = [...A, ...B] as const;
const OBJ_BASE = { "hero:classic": 1, normal: 2 };
const OBJ_L = { ...OBJ_BASE, l: 3 };
const OBJ_R = { ...OBJ_BASE, r: 4 };
const OBJ_FINAL = { ...OBJ_L, ...OBJ_R };
const hp = col.int({ min: 1 });
const sec = col.num({ min: 0 });
export const heroes = defineTable("heroes", {
  columns: {
    id: col.id(),
    hp,
    "kind:all": col.enum(ALL),
    "kind:obj": col.enum(Object.keys(OBJ_FINAL)),
    "kind:ns": col.enum(Leaf.TAGS),
  },
});
export const cfg = defineConstantsTable("cfg", {
  units: { sec },
  entries: { "rate:sec": "sec", directFlag: col.bool() },
});`;
    const schemas = parseStaticTableSchemas(src, {
      filePath: "/proj/src/tables.ts",
      resolveModule: (spec) => {
        const path = spec.replace(/^\.\//, "/proj/src/") + ".ts";
        const content = files[path];
        return content !== undefined ? { resolvedPath: path, content } : undefined;
      },
    });
    const heroes = schemas.get("heroes");
    expect(heroes?.columns.get("hp")?.tsType).toBe("number");
    expect(heroes?.columns.get("kind:all")?.tsType).toBe('"fire" | "ice" | "wind" | "earth"');
    expect(heroes?.columns.get("kind:obj")?.tsType).toBe('"hero:classic" | "normal" | "l" | "r"');
    expect(heroes?.columns.get("kind:ns")?.tsType).toBe('"tank" | "burst"');

    const cfg = schemas.get("cfg");
    expect(cfg?.columns.get("unit")?.tsType).toBe('"sec"');
    expect(cfg?.constants?.units?.get("sec")?.tsType).toBe("number");
    expect(cfg?.constants?.entries?.get("rate:sec")).toEqual({ kind: "unit", unit: "sec" });
  });

  test("transitive integer-keyed col.ref emits numeric primary/composite keys and typechecks with mixed constants under tsc --runExternalCode", async () => {
    const repoNodeModules = resolve(import.meta.dir, "../../../../../node_modules");
    const tablesEntry = resolve(import.meta.dir, "../../../../features/tables/src/index.ts");
    const proj = join(tempRoot, "r2-intref-mixed-e2e");
    rmSync(proj, { recursive: true, force: true });
    mkdirSync(join(proj, "src"), { recursive: true });
    mkdirSync(join(proj, "data"), { recursive: true });
    symlinkSync(repoNodeModules, join(proj, "node_modules"), "dir");

    // `# [fmt]` comment line before real `[fmt]` section verifies anchored bunfig parsing.
    writeFileSync(
      join(proj, "bunfig.toml"),
      `# [fmt]\n# printWidth = 120\n[fmt]\nprintWidth = 100\n`,
    );
    writeFileSync(
      join(proj, "takten.json"),
      JSON.stringify({ name: "r2-intref", tables: { dir: "data", schema: "src/tables.ts" } }),
    );
    writeFileSync(
      join(proj, "src/tables.ts"),
      `import { col, defineConstantsTable, defineDatabase, defineTable } from "@takten/tables/schema";
export const DIFFICULTIES = ["normal", "hard"] as const;
export const stages = defineTable("stages", {
  key: "stage",
  columns: { stage: col.int(), name: col.string() },
});
export const stageWaves = defineTable("stage_waves", {
  key: "stage",
  columns: { stage: col.ref(() => stages), count: col.int() },
});
export const stageSlots = defineTable("stage_slots", {
  key: ["stage", "slot"],
  columns: { stage: col.ref(() => stages), slot: col.int(), enemy: col.string() },
});
export const settings = defineConstantsTable("settings", {
  keyColumn: "id",
  valueColumn: "value",
  typeColumn: "unit",
  units: {
    count: col.int(),
    flag: col.bool(),
    difficulty: col.enum(DIFFICULTIES),
  },
});
export default defineDatabase({ tables: { stages, stageWaves, stageSlots, settings } });
`,
    );
    writeFileSync(join(proj, "data/stages.csv"), "stage,name\n1,forest\n2,cave\n");
    writeFileSync(join(proj, "data/stage_waves.csv"), "stage,count\n1,4\n2,6\n");
    writeFileSync(join(proj, "data/stage_slots.csv"), "stage,slot,enemy\n1,2,slime\n");
    writeFileSync(
      join(proj, "data/settings.csv"),
      "id,value,unit\nmax_lives,3,count\ncrit_enabled,true,flag\ndefault_diff,hard,difficulty\n",
    );
    writeFileSync(
      join(proj, "src/use.ts"),
      `import type { TablesApi } from "@takten/tables";
import {
  settings,
  stage_slots,
  stage_waves,
  type StageSlotsKey,
  type StageSlotsRow,
  type StageWavesId,
} from "@project/tables";

export function verify(tables: TablesApi) {
  const waveId: StageWavesId = 1;
  const wave = tables.get(stage_waves, waveId);
  const waveStage: 1 | 2 = wave.stage;
  const slotKey: StageSlotsKey = [1, 2];
  const slotRow: StageSlotsRow = tables.get(stage_slots, slotKey);
  const cfg = tables.constants(settings);
  const lives: number = cfg.max_lives;
  const crit: boolean = cfg.crit_enabled;
  const diff: "normal" | "hard" = cfg.default_diff;
  return { waveStage, slotEnemy: slotRow.enemy, lives, crit, diff };
}
`,
    );
    writeFileSync(
      join(proj, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          skipLibCheck: true,
          noEmit: true,
          types: ["bun"],
          paths: { "@takten/tables": [tablesEntry] },
        },
        include: ["src/use.ts"],
      }),
    );

    const setup = await Effect.runPromise(ensureControlledLspConfig(proj));
    expect(setup.mode).toBe("controlled-mapper");
    if (setup.mode !== "controlled-mapper") return;

    const schemas = parseStaticTableSchemas(readFileSync(join(proj, "src/tables.ts"), "utf8"));
    expect(schemas.get("stage_waves")?.columns.get("stage")?.isIntScalar).toBe(true);
    const waveOut = transformContentFile(
      "data/stage_waves.csv",
      readFileSync(join(proj, "data/stage_waves.csv"), "utf8"),
      { tableSchema: schemas.get("stage_waves") },
    );
    expect(waveOut.text).toContain("  readonly 1: { readonly stage: 1;");
    const slotOut = transformContentFile(
      "data/stage_slots.csv",
      readFileSync(join(proj, "data/stage_slots.csv"), "utf8"),
      { tableSchema: schemas.get("stage_slots") },
    );
    expect(slotOut.text).toContain("export type RowKey = readonly [1, 2];");

    const fmtCheck = Bun.spawnSync(["bun", "fmt", "--check", CONTROLLED_TSCONFIG_NAME], {
      cwd: proj,
    });
    expect(fmtCheck.exitCode).toBe(0);

    const tscCheck = Bun.spawnSync(
      [tscBin, "--noEmit", "--runExternalCode", "-p", setup.configPath],
      { cwd: proj },
    );
    expect(tscCheck.stdout.toString()).toBe("");
    expect(tscCheck.stderr.toString()).toBe("");
    expect(tscCheck.exitCode).toBe(0);
  });

  test("emits literal _IDS/_KEYS tuples, resolves Set+slice enum lists, and flattens nested PrefabShapes under tsc --runExternalCode", async () => {
    const repoNodeModules = resolve(import.meta.dir, "../../../../../node_modules");
    const tablesEntry = resolve(import.meta.dir, "../../../../features/tables/src/index.ts");
    const sceneEntry = resolve(import.meta.dir, "../../../../scene/src/index.ts");
    const proj = join(tempRoot, "lsp-tuple-nested-prefab");
    rmSync(proj, { recursive: true, force: true });
    mkdirSync(join(proj, "src"), { recursive: true });
    mkdirSync(join(proj, "data"), { recursive: true });
    mkdirSync(join(proj, "prefabs"), { recursive: true });
    mkdirSync(join(proj, "scenes"), { recursive: true });
    writeFileSync(
      join(proj, "scenes/main.scene"),
      JSON.stringify({
        entities: {
          arena: { prefab: "prefabs/boss" },
          filtered: { prefab: "prefabs/boss", removed: { "boss/holder": true } },
          beacon: { prefab: "prefabs/glow", parent: "tower" },
          tower: { Transform3D: {} },
          sky: { domain: "presentation", Transform3D: {} },
          hero: { Transform3D: {}, presentation: { components: { Model3D: {} } } },
        },
      }),
    );
    symlinkSync(repoNodeModules, join(proj, "node_modules"), "dir");
    writeFileSync(
      join(proj, "takten.json"),
      JSON.stringify({
        name: "lsp-tuple-nested",
        tables: { dir: "data", schema: "src/tables.ts" },
      }),
    );

    writeFileSync(
      join(proj, "src/tables.ts"),
      `import { col, defineDatabase, defineTable } from "@takten/tables/schema";
const ALL_TAGS = ["skip", "fire", "ice"] as const;
const CLASSES = ["ice", "blade"] as const;
const SKILLS = { idle: 0, slash: 1, dash: 2 } as const;
export const weapons = defineTable("weapons", {
  columns: {
    id: col.id(),
    tags: col.list(col.enum(["melee", ...new Set([...ALL_TAGS.slice(1), ...CLASSES])]), {
      unique: true,
    }),
    modes: col.list(col.enum(["a", "b", "c"].slice(1))),
    skills: col.list(col.enum(Object.keys(SKILLS).slice(1))),
  },
});
export const combos = defineTable("combos", {
  key: ["weapon", "tier"],
  columns: {
    weapon: col.ref(() => weapons),
    tier: col.int(),
  },
});
export default defineDatabase({ tables: { weapons, combos } });
`,
    );
    writeFileSync(
      join(proj, "data/weapons.csv"),
      "id,tags,modes,skills\nsword,melee|fire,b,slash\naxe,blade,c,dash\n",
    );
    writeFileSync(join(proj, "data/combos.csv"), "weapon,tier\nsword,1\n");
    writeFileSync(
      join(proj, "prefabs/glow.prefab"),
      JSON.stringify({
        root: "lamp",
        entities: { lamp: { domain: "presentation", Transform3D: {} } },
      }),
    );
    writeFileSync(
      join(proj, "prefabs/enemy.prefab"),
      JSON.stringify({
        entities: {
          sub: { Enemy: {}, Transform3D: {} },
          marker: {},
          holder: { Transform3D: {} },
          flare: { domain: "presentation", parent: "holder", Transform3D: {} },
          light: { domain: "presentation", parent: "sub", Transform3D: {} },
        },
        root: "sub",
      }),
    );
    writeFileSync(
      join(proj, "prefabs/boss.prefab"),
      JSON.stringify({
        entities: {
          boss: {
            prefab: "prefabs/enemy",
            added: {
              sub: { BossBrain: {} },
              marker: { MarkerTag: {} },
            },
          },
        },
        root: "boss",
      }),
    );
    writeFileSync(
      join(proj, "src/use.ts"),
      `import { COMBOS_KEYS, WEAPONS_IDS, type WeaponsRow } from "@project/tables";
import type { PrefabShapes } from "@project/prefabs";
import { sceneEntities, type PresentationParts } from "@project/documents";
import type { SceneInstance, SceneEntities } from "@takten/scene/runtime";
declare const visit: SceneInstance;
const entities: SceneEntities<"arena/boss/sub" | "arena/boss/marker" | "hero"> = sceneEntities["scenes/main.scene"](visit);
sceneEntities["scenes/main.scene"](visit).require(visit.world, "arena/boss/sub");
// @ts-expect-error Pure display parts are absent from the game World.
sceneEntities["scenes/main.scene"](visit).get(visit.world, "arena/boss/light");
// @ts-expect-error A visual child of a mixed prefab has no simulation override.
export const visualSpawnPart: keyof PrefabShapes["boss"] = "boss/light";
export const art: PresentationParts["scenes/main.scene"][] = ["sky", "hero", "arena/boss/light", "arena/boss/sub"];
export const glow: PresentationParts["prefabs/boss.prefab"] = "boss/light";
export const beacon: PresentationParts["scenes/main.scene"][] = ["tower", "beacon/lamp"];
// @ts-expect-error Removing the anchor also removes its visual subtree.
export const removed: PresentationParts["scenes/main.scene"] = "filtered/boss/flare";
// @ts-expect-error The marker is game-only.
export const gameOnly: PresentationParts["scenes/main.scene"] = "arena/boss/marker";

declare function takesNonEmpty<T extends readonly [string, ...string[]]>(ids: T): T[number];
export const pickedId: "sword" | "axe" = takesNonEmpty(WEAPONS_IDS);
export const firstId: "sword" = WEAPONS_IDS[0];
export const firstCombo: readonly ["sword", 1] = COMBOS_KEYS[0];
export const firstTag: "melee" | "fire" | "ice" | "blade" | undefined = ({} as WeaponsRow).tags[0];
export const firstMode: "b" | "c" | undefined = ({} as WeaponsRow).modes[0];
export const firstSkill: "slash" | "dash" | undefined = ({} as WeaponsRow).skills[0];
// @ts-expect-error sliced-off first element "a" must not be in enum
export const badMode: typeof firstMode = "a";
// @ts-expect-error sliced-off first key "idle" must not be in enum
export const badSkill: typeof firstSkill = "idle";
export type BossSubEntity = keyof PrefabShapes["boss"];
export const bossSubCheck: BossSubEntity = "boss/sub";
export const bossMarkerCompCheck: keyof PrefabShapes["boss"]["boss/marker"] = "MarkerTag";
// @ts-expect-error empty marker entity merged with added must only contain "MarkerTag" (not Record<string, never>)
export const bossMarkerBadComp: keyof PrefabShapes["boss"]["boss/marker"] = "WrongComp";
`,
    );
    const parsedSchemas = parseStaticTableSchemas(
      readFileSync(join(proj, "src/tables.ts"), "utf8"),
    );
    expect(parsedSchemas.get("weapons")?.columns.get("modes")?.tsType).toBe(
      'readonly ("b" | "c")[]',
    );
    expect(parsedSchemas.get("weapons")?.columns.get("skills")?.tsType).toBe(
      'readonly ("slash" | "dash")[]',
    );
    const tablesSchemaEntry = resolve(import.meta.dir, "../../../../features/tables/src/schema.ts");
    const sceneRuntimeEntry = resolve(import.meta.dir, "../../../../scene/src/runtime.ts");
    writeFileSync(
      join(proj, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          noUncheckedIndexedAccess: true,
          skipLibCheck: true,
          noEmit: true,
          types: ["bun"],
          paths: {
            "@takten/tables": [tablesEntry],
            "@takten/tables/schema": [tablesSchemaEntry],
            "@takten/scene": [sceneEntry],
            "@takten/scene/runtime": [sceneRuntimeEntry],
          },
        },
        include: ["src/use.ts"],
      }),
    );

    const setup = await Effect.runPromise(ensureControlledLspConfig(proj));
    expect(setup.mode).toBe("controlled-mapper");
    if (setup.mode !== "controlled-mapper") return;

    const tscCheck = Bun.spawnSync(
      [tscBin, "--noEmit", "--runExternalCode", "-p", setup.configPath],
      { cwd: proj },
    );
    expect(tscCheck.stdout.toString()).toBe("");
    expect(tscCheck.stderr.toString()).toBe("");
    expect(tscCheck.exitCode).toBe(0);
  });

  test("parseStaticTableSchemas handles nested template literal expressions and comments without corruption", () => {
    const src = `
import { col, defineDatabase, defineTable } from "@takten/tables/schema";
const note = \`prefix \${\`nested \${"}" + "/*"} backtick\`} suffix\`;
export const heroes = defineTable("heroes", {
  columns: {
    id: col.id(),
    hp: col.int(),
    tag: col.enum(["warrior", "mage"] as const),
  },
});
export const keepNote = note;
export default defineDatabase({ tables: { heroes } });
`;
    const parsed = parseStaticTableSchemas(src);
    expect(parsed.get("heroes")?.columns.get("hp")?.tsType).toBe("number");
    expect(parsed.get("heroes")?.columns.get("tag")?.tsType).toBe('"warrior" | "mage"');
  });

  test("controlledConfig uses Bun.TOML.parse to ignore commented [fmt] sections in bunfig.toml", async () => {
    const proj = join(tempRoot, "bunfig-toml-comments");
    mkdirSync(join(proj, "src"), { recursive: true });
    mkdirSync(join(proj, "tables"), { recursive: true });
    writeFileSync(join(proj, "src/index.ts"), "export const ok = 1;\n");
    writeFileSync(join(proj, "tables/items.csv"), "id,hp\nslime,10\n");
    writeFileSync(
      join(proj, "bunfig.toml"),
      [
        "# [fmt]",
        "# printWidth = 40",
        "[fmt]",
        'quote = "double" # inline comment',
        "printWidth = 120",
      ].join("\n"),
    );
    writeFileSync(
      join(proj, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { strict: true } }),
    );

    const setup = await Effect.runPromise(ensureControlledLspConfig(proj));
    expect(setup.mode).toBe("controlled-mapper");
  });
});
