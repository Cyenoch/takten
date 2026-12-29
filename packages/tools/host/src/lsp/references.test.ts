import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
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
import { logLayer } from "@takten/log/effect";
import { Deferred, Effect, Exit, Fiber, Layer, Scope, Stream, SubscriptionRef } from "effect";

import { auditTsconfigContentMappers } from "../contentMapper/controlledConfig";
import { ENGINE_ROOT, enginePackages } from "../enginePackages";
import {
  ProjectLsp,
  hashSourceText,
  type ProjectLspOptions,
  type TsCodeRefSnapshot,
} from "./index";
import { collectConfigFileHashes } from "./references";
import type { TsApiModules } from "./tsApi";

setDefaultTimeout(30_000);

const REPO_ROOT = resolve(ENGINE_ROOT, "..");
const EFFECT_DIST = resolve(REPO_ROOT, "node_modules/effect/dist/index");

function runWithLsp<A, E>(
  options: string | ProjectLspOptions,
  program: Effect.Effect<A, E, ProjectLsp>,
): Promise<A> {
  const opts = typeof options === "string" ? { projectRoot: options } : options;
  const layer = ProjectLsp.layer(opts).pipe(Layer.provide(logLayer));
  return Effect.runPromise(program.pipe(Effect.provide(layer), Effect.scoped));
}

/** Creates a minimal self-contained project wired to real `@takten/i18n`, `@takten/text`, `@takten/core`, `@takten/ecs`. */
function createFixtureProject(
  rootDir: string,
  name: string,
  files: Readonly<Record<string, string>>,
): string {
  const dir = join(rootDir, name);
  mkdirSync(join(dir, ".takten"), { recursive: true });
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "tables"), { recursive: true });
  mkdirSync(join(dir, "locales"), { recursive: true });

  const pkgs = enginePackages("game");
  const paths: Record<string, string[]> = {
    "@project/*": ["./.takten/*"],
    "@takten/tables": ["./.takten/tables-runtime.ts"],
    effect: [EFFECT_DIST],
  };
  for (const [spec, target] of pkgs) {
    paths[spec] = [target];
  }

  writeFileSync(
    join(dir, ".takten/game.d.ts"),
    readFileSync(join(ENGINE_ROOT, "tools/build/types/game.d.ts")),
  );

  writeFileSync(
    join(dir, "takten.json"),
    JSON.stringify(
      {
        name,
        i18n: { dir: "locales", source: "zh-CN", locales: ["en"] },
      },
      null,
      2,
    ) + "\n",
  );

  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2023",
          lib: ["ES2023", "DOM"],
          module: "ESNext",
          moduleResolution: "Bundler",
          strict: true,
          noUncheckedIndexedAccess: true,
          noEmit: true,
          skipLibCheck: true,
          paths,
        },
        include: ["src", ".takten/*.ts"],
      },
      null,
      2,
    ) + "\n",
  );

  // Minimal runtime contract matching `@takten/tables` design (§3.2 / §6.2)
  writeFileSync(
    join(dir, ".takten/tables-runtime.ts"),
    `import { Context, type Effect } from "effect";

export interface MainTableRef<Id extends string, Row> {
  readonly kind: "main";
  readonly name: string;
  readonly schemaHash: string;
  readonly ids: readonly Id[];
  readonly _row?: Row;
}

export interface SubpackageTableRef<Id extends string, Row> {
  readonly kind: "subpackage";
  readonly name: string;
  readonly path: string;
  readonly subpackage: string;
  readonly schemaHash: string;
  readonly expectedIds: readonly Id[];
  readonly _row?: Row;
}

export interface MainGroupedTableRef<GroupKey extends string = string, Row = unknown> {
  readonly kind: "main-grouped";
  readonly name: string;
  readonly _gk?: GroupKey;
  readonly _row?: Row;
}

export interface MainConstantsTableRef<Values extends object = object, Row = unknown> {
  readonly kind: "main-constants";
  readonly name: string;
  readonly _values?: Values;
  readonly _row?: Row;
}

export interface LoadedTable<Id extends string, Row> {
  readonly name: string;
  get(id: Id): Row;
  tryGet(id: Id | string): Row | undefined;
  has(id: Id | string): boolean;
  readonly byId: Readonly<Record<Id, Row>>;
  readonly all: readonly Row[];
  readonly ids: readonly Id[];
}

export interface TablesApi {
  get<Id extends string, Row>(ref: MainTableRef<Id, Row>, id: Id): Row;
  tryGet<Id extends string, Row>(ref: MainTableRef<Id, Row>, id: Id | string): Row | undefined;
  has<Id extends string, Row>(ref: MainTableRef<Id, Row>, id: Id | string): boolean;
  byId<Id extends string, Row>(ref: MainTableRef<Id, Row>): Readonly<Record<Id, Row>>;
  all<Row>(ref: MainTableRef<any, Row> | MainGroupedTableRef<any, Row>): readonly Row[];
  ids<Id extends string, Row>(ref: MainTableRef<Id, Row>): readonly Id[];
  values<Values extends object, Row>(ref: MainConstantsTableRef<Values, Row>): Values;
  load<Id extends string, Row>(ref: SubpackageTableRef<Id, Row>): Effect.Effect<LoadedTable<Id, Row>, Error>;
}

export class Tables extends Context.Service<Tables, TablesApi>()("@takten/tables/Tables") {}

export function defineMainTable<Id extends string, Row>(spec: {
  readonly name: string;
  readonly schemaHash: string;
  readonly ids: readonly Id[];
}): MainTableRef<Id, Row> {
  return { kind: "main", ...spec };
}

export function defineSubpackageTable<Id extends string, Row>(spec: {
  readonly name: string;
  readonly path: string;
  readonly subpackage: string;
  readonly schemaHash: string;
  readonly expectedIds: readonly Id[];
}): SubpackageTableRef<Id, Row> {
  return { kind: "subpackage", ...spec };
}
`,
  );

  writeFileSync(
    join(dir, ".takten/messages.ts"),
    `export interface MessageParamsMap {
  readonly "npc.greet": { readonly name: string };
  readonly "weapon.fork.name": never;
  readonly "weapon.pepper.name": never;
  readonly "hud.eggs": { readonly count: number };
  readonly "item.fork.name": never;
  readonly "floor.1.title": never;
  readonly "floor.2.title": never;
}

export type MessageKey = keyof MessageParamsMap;

export type MessageKeyFor<Params = never> = {
  [K in keyof MessageParamsMap]: [Params] extends [never]
    ? [MessageParamsMap[K]] extends [never]
      ? K
      : never
    : [MessageParamsMap[K]] extends [never]
      ? never
      : K;
}[keyof MessageParamsMap];
`,
  );

  writeFileSync(
    join(dir, ".takten/tables.ts"),
    `import {
  defineMainTable,
  defineSubpackageTable,
  type MainTableRef,
  type SubpackageTableRef,
} from "@takten/tables";
import type { MessageKeyFor } from "./messages";

export type WeaponId = "pepper-mill" | "fork";

export interface WeaponRow {
  readonly id: WeaponId;
  readonly name_key: MessageKeyFor<never>;
  readonly attack: "sweep" | "burst";
  readonly damage: number;
  readonly cooldown: number;
  readonly crit_chance?: number;
}

export const WEAPON_IDS = ["pepper-mill", "fork"] as const satisfies readonly WeaponId[];

export const weapons: MainTableRef<WeaponId, WeaponRow> = defineMainTable({
  name: "weapons",
  schemaHash: "4a18f2b0",
  ids: WEAPON_IDS,
});

export type DialogueCh2Id = "intro-1" | "intro-2";

export interface DialogueCh2Row {
  readonly id: DialogueCh2Id;
  readonly speaker: string;
  readonly line_key: MessageKeyFor<never>;
}

export const DIALOGUE_CH2_IDS = ["intro-1", "intro-2"] as const satisfies readonly DialogueCh2Id[];

export const dialogues_ch2: SubpackageTableRef<DialogueCh2Id, DialogueCh2Row> =
  defineSubpackageTable({
    name: "dialogues_ch2",
    path: "@table/dialogues_ch2.json",
    subpackage: "chapter2",
    schemaHash: "9c41e0a7",
    expectedIds: DIALOGUE_CH2_IDS,
    readRow: (r) => ({
      id: r.at("id").oneOf(DIALOGUE_CH2_IDS),
      speaker: r.at("speaker").string(),
      line_key: r.at("line_key").oneOf(["weapon.fork.name", "weapon.pepper.name"] as const),
    }),
  });
`,
  );

  writeFileSync(
    join(dir, "tables/weapons.csv"),
    `id,name_key,attack,damage,cooldown,crit_chance\npepper-mill,weapon.pepper.name,burst,24,0.45,\nfork,weapon.fork.name,sweep,38,0.8,0.15\n`,
  );
  writeFileSync(
    join(dir, "tables/dialogues_ch2.csv"),
    `id,speaker,line_key\nintro-1,chef,weapon.fork.name\nintro-2,egg,weapon.pepper.name\n`,
  );
  writeFileSync(
    join(dir, "locales/zh-CN.messages"),
    JSON.stringify(
      {
        "floor.1.title": "第一层",
        "floor.2.title": "第二层",
        "hud.eggs": "{count} 颗蛋",
        "item.fork.name": "餐叉",
        "npc.greet": "{name}，欢迎回来！",
        "weapon.fork.name": "餐叉",
        "weapon.pepper.name": "研磨胡椒器",
      },
      null,
      2,
    ) + "\n",
  );

  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(resolve(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

const waitForSnapshot = (
  predicate: (snap: TsCodeRefSnapshot) => boolean,
  timeoutMs = 10_000,
): Effect.Effect<TsCodeRefSnapshot, Error, ProjectLsp> =>
  Effect.gen(function* () {
    const lsp = yield* ProjectLsp;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const snap = yield* SubscriptionRef.get(lsp.codeReferences);
      if (predicate(snap)) return snap;
      yield* Effect.sleep("20 millis");
    }
    const last = yield* SubscriptionRef.get(lsp.codeReferences);
    return yield* Effect.fail(
      new Error(
        `Timed out waiting for snapshot condition (last status=${last.status}, reason=${last.reason ?? ""})`,
      ),
    );
  });

let tempDir: string;
beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), "engine-lsp-refs-test-"));
});
afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe("TsCodeReferenceScanner", () => {
  test("only a final, statically known table name can narrow row coverage", async () => {
    const project = createFixtureProject(tempDir, "descriptor-overrides", {
      "tables/camp.csv": "id,text\nopen,Camp\n",
      "tables/dialogue.csv": "id,text\nopen,Dialogue\n",
      "src/main.ts": `import { defineMainTable as bind, type MainTableRef, type TablesApi } from "@takten/tables";

interface Row { readonly text: string }
const fields = { kind: "main", keyColumn: "id", keyType: "string", schemaHash: "a1", ids: ["open"] } as const;
function defineMainTable(defaults: {name: string}, quest: boolean): MainTableRef<string, Row> {
  return { ...fields, name: quest ? "dialogue" : defaults.name };
}
export function read(tables: TablesApi, quest: boolean) {
  const spread: MainTableRef<string, Row> = { ...fields, name: "camp", ...(quest ? { name: "dialogue" } : {}) };
  const computed: MainTableRef<string, Row> = { ...fields, name: "camp", [quest ? "name" : "extra"]: "dialogue" };
  const custom = defineMainTable({ name: "camp" }, quest);
  const factory = bind<string, Row>({ ...fields, name: "camp", ...(quest ? { name: "dialogue" } : {}) });
  const fixed: MainTableRef<string, Row> = { ...fields, ...(quest ? { name: "camp" } : {}), name: "dialogue" };
  const aliased = bind<string, Row>({ ...fields, name: "dialogue" });
  return [
    tables.get(spread, "open"),
    tables.get(computed, "open"),
    tables.get(custom, "open"),
    tables.get(factory, "open"),
    tables.get(fixed, "open"),
    tables.get(aliased, "open"),
  ];
}
`,
    });
    const snapshot = await runWithLsp(
      project,
      Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
    );
    expect(snapshot.tablesCoverage.camp?.rows).toBe("unknown-code");
    expect(snapshot.tablesCoverage.dialogue?.rows).toBe("unknown-code");
    expect(
      snapshot.unknownReasons.filter(
        (reason) => reason.kind === "table-escape" && reason.table === undefined,
      ),
    ).toHaveLength(4);
    expect(
      snapshot.sites
        .filter(({ target }) => target.kind === "table-row")
        .map(({ target }) => target),
    ).toEqual([
      { kind: "table-row", table: "dialogue", key: "open" },
      { kind: "table-row", table: "dialogue", key: "open" },
    ]);
  });

  test("a reassigned or escaped object descriptor cannot prove the table used by a later read", async () => {
    const project = createFixtureProject(tempDir, "mutable-descriptors", {
      "tables/camp.csv": "id,text\nopen,Camp\n",
      "tables/dialogue.csv": "id,text\nopen,Dialogue\n",
      "src/main.ts": `import type { MainTableRef, TablesApi } from "@takten/tables";

interface Row { readonly text: string }
const fields = { kind: "main", keyColumn: "id", keyType: "string", schemaHash: "a1", ids: ["open"] } as const;
export function read(tables: TablesApi, quest: boolean) {
  let chosen: MainTableRef<string, Row> = { ...fields, name: "camp" };
  const assigned: MainTableRef<string, Row> = { ...fields, name: "camp" };
  if (quest) {
    chosen = { ...fields, name: "dialogue" };
    Object.assign(assigned, { name: "dialogue" });
  }
  return [tables.get(chosen, "open"), tables.get(assigned, "open")];
}
`,
    });
    const snapshot = await runWithLsp(
      project,
      Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
    );
    expect(snapshot.tablesCoverage.dialogue?.rows).toBe("unknown-code");
    expect(snapshot.sites.filter(({ target }) => target.kind === "table-row")).toEqual([]);
  });

  test("passing an imported mutable descriptor outside Tables keeps row coverage open", async () => {
    const project = createFixtureProject(tempDir, "escaped-table-import", {
      "tables/camp.csv": "id,text\nopen,Camp\n",
      "tables/dialogue.csv": "id,text\nopen,Dialogue\n",
      "src/refs.ts": `import type { MainTableRef } from "@takten/tables";
export const source: MainTableRef<string, {text: string}> = {
  kind: "main", keyColumn: "id", keyType: "string", schemaHash: "a1", ids: ["open"], name: "camp",
};
`,
      "src/main.ts": `import type { TablesApi } from "@takten/tables";
import { source } from "./refs";
export function read(tables: TablesApi, quest: boolean) {
  if (quest) Object.assign(source, { name: "dialogue" });
  return tables.get(source, "open");
}
`,
    });
    const snapshot = await runWithLsp(
      project,
      Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
    );
    expect(snapshot.tablesCoverage.dialogue?.rows).toBe("unknown-code");
    expect(snapshot.sites.filter(({ target }) => target.kind === "table-row")).toEqual([]);
  });

  test("a namespace escape invalidates mutable descriptors before scanning reads in other files", async () => {
    const project = createFixtureProject(tempDir, "namespace-escape", {
      "tables/camp.csv": "id,text\nopen,Camp\n",
      "tables/dialogue.csv": "id,text\nopen,Dialogue\n",
      "src/refs.ts": `import { defineMainTable, type MainTableRef } from "@takten/tables";
interface Line { readonly text: string }
export const current: MainTableRef<string, Line> = {
  kind: "main", keyColumn: "id", keyType: "string", schemaHash: "a1", ids: ["open"], name: "camp",
};
export const fixed = defineMainTable<string, Line>({ name: "dialogue", schemaHash: "b1", ids: ["open"] });
`,
      "src/forward.ts": 'export * from "./refs";\n',
      "src/main.ts": `import type { TablesApi } from "@takten/tables";
import * as refs from "./refs";
export function read(tables: TablesApi) {
  return [tables.get(refs.current, "open").text, tables.get(refs.fixed, "open").text];
}
`,
      "src/switch.ts": `import * as pages from "./forward";
export function change() {
  const active: { current: { name: string } } = { ...pages };
  active.current.name = "dialogue";
}
`,
    });
    const snapshot = await runWithLsp(
      project,
      Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
    );
    expect(snapshot.tablesCoverage.dialogue?.rows).toBe("unknown-code");
    expect(snapshot.tablesCoverage.camp?.rows).toBe("unknown-code");
    expect(snapshot.sites.map(({ target, location }) => [location.file, target])).toEqual([
      ["src/main.ts", { kind: "table-row", table: "dialogue", key: "open" }],
      ["src/main.ts", { kind: "table-column", table: "dialogue", column: "text" }],
      ["src/refs.ts", { kind: "table-row", table: "dialogue", key: "open" }],
    ]);
  });

  test("direct namespace reads keep an unescaped descriptor precise through a type alias", async () => {
    const project = createFixtureProject(tempDir, "namespace-read", {
      "src/refs.ts": `import type { MainTableRef } from "@takten/tables";
type Ref = MainTableRef<string, { readonly damage: number }>;
export const current: Ref = {
  kind: "main", keyColumn: "id", keyType: "string", schemaHash: "a1", ids: ["fork"], name: "weapons",
};
`,
      "src/main.ts": `import type { TablesApi } from "@takten/tables";
import * as refs from "./refs";
export function read(tables: TablesApi) {
  return tables.get(refs["current"], "fork").damage;
}
`,
    });
    const snapshot = await runWithLsp(
      project,
      Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
    );
    expect(snapshot.status).toBe("complete");
    expect(snapshot.sites.map(({ target, location }) => [location.file, target])).toEqual([
      ["src/main.ts", { kind: "table-row", table: "weapons", key: "fork" }],
      ["src/main.ts", { kind: "table-column", table: "weapons", column: "damage" }],
      ["src/refs.ts", { kind: "table-row", table: "weapons", key: "fork" }],
    ]);
  });

  test("using a generated ID list in other descriptors preserves the declaring table", async () => {
    const project = createFixtureProject(tempDir, "shared-generated-ids", {
      "tables/copies.csv": "id,text\nfork,Copy\npepper-mill,Spare\n",
      "src/main.ts": `import { defineMainTable, type MainTableRef, type TablesApi } from "@takten/tables";
import { WEAPON_IDS as ids } from "@project/tables";
interface Copy { readonly text: string }
const first: MainTableRef<string, Copy> = {
  kind: "main", keyColumn: "id", keyType: "string", schemaHash: "a1", name: "copies", ids: ids,
};
const second = defineMainTable<string, Copy>({ name: "copies", schemaHash: "a1", ids });
export function read(tables: TablesApi) {
  return [tables.get(first, "fork"), tables.get(second, "fork")];
}
`,
    });
    const snapshot = await runWithLsp(
      project,
      Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
    );
    expect(snapshot.tablesCoverage.weapons?.rows).toBe("unknown-code");
    expect(snapshot.tablesCoverage.copies?.rows).toBe("unknown-code");
    expect(snapshot.tablesCoverage.dialogues_ch2?.rows).toBe("complete");
    expect(
      snapshot.unknownReasons.filter((r) => r.table === "weapons").map((r) => r.location?.line),
    ).toEqual([5, 7]);
  });

  test("indexing a nested module protects only the selected list, including a mixed barrel", async () => {
    const project = createFixtureProject(tempDir, "nested-ids", {
      "src/exports.ts":
        'export * as tables from "@project/tables";\nexport { setMessage } from "@takten/text";\n',
      "src/main.ts": `import * as data from "./exports";
export const first = data["tables"]["WEAPON_IDS"][0];
`,
    });
    const snapshot = await runWithLsp(
      project,
      Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
    );
    expect(snapshot.tablesCoverage.weapons?.rows).toBe("unknown-code");
    expect(snapshot.tablesCoverage.dialogues_ch2?.rows).toBe("complete");
    expect(snapshot.messagesCoverage).toBe("complete");
  });

  test("a module passed through a promise keeps its exported ID lists protected", async () => {
    const project = createFixtureProject(tempDir, "async-ids", {
      "src/options.ts": 'export { DIALOGUE_CH2_IDS as entries } from "@project/tables";\n',
      "src/main.ts": `export const first = import("./options").then(({ entries }) => entries[0]);
`,
    });
    const snapshot = await runWithLsp(
      project,
      Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
    );
    expect(snapshot.tablesCoverage.dialogues_ch2?.rows).toBe("unknown-code");
    expect(snapshot.tablesCoverage.weapons?.rows).toBe("complete");
  });

  test("manually supplied ID lists also constrain rows not passed to get", async () => {
    const project = createFixtureProject(tempDir, "expected-ids", {
      "tables/copies.csv": "id,text\nfork,Fork\npepper-mill,Spare\n",
      "src/main.ts": `import { defineMainTable, type TablesApi } from "@takten/tables";
const copies = defineMainTable<string, { id: string }>({
  name: "copies", schemaHash: "a1", ids: ["fork", "pepper-mill"],
});
export function read(tables: TablesApi) {
  return tables.get(copies, "fork");
}
`,
    });
    const snapshot = await runWithLsp(
      project,
      Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
    );
    expect(snapshot.status).toBe("complete");
    expect(
      snapshot.sites.some(
        ({ target, location }) =>
          target.kind === "table-row" &&
          target.table === "copies" &&
          target.key === "pepper-mill" &&
          location.line === 3,
      ),
    ).toBe(true);
  });

  test("row and LoadedTable references distinguish concrete Pick arguments", async () => {
    const project = createFixtureProject(tempDir, "concrete-row-types", {
      "src/main.ts": `import { createLoadedTable, type LoadedTable, type MainTableRef, type TablesApi } from "@takten/tables";
import type { WeaponRow, DialogueCh2Row } from "@project/tables";

const weapon: MainTableRef<string, Pick<WeaponRow, "damage">> = {
  kind: "main", keyColumn: "id", keyType: "string", schemaHash: "a1", ids: ["fork"], name: "weapons",
};
const dialogue: MainTableRef<string, Pick<DialogueCh2Row, "speaker">> = {
  kind: "main", keyColumn: "id", keyType: "string", schemaHash: "b1", ids: ["intro-1"], name: "dialogues_ch2",
};
export function read(tables: TablesApi, loaded: LoadedTable<string, Pick<WeaponRow, "damage">>) {
  return [tables.get(weapon, "fork").damage, tables.get(dialogue, "intro-1").speaker, loaded.get("fork").damage];
}
export function other(p: Pick<{ damage: number, visible: boolean }, "damage">, point: Pick<{x: number}, "x">) {
  const local = createLoadedTable("preview", ["one"], [p]);
  return p.damage + point.x + local.get("one").damage;
}
`,
    });
    const snapshot = await runWithLsp(
      project,
      Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
    );
    expect(snapshot.status).toBe("complete");
    expect(snapshot.sites.map(({ target }) => target)).toEqual([
      { kind: "table-row", table: "weapons", key: "fork" },
      { kind: "table-row", table: "dialogues_ch2", key: "intro-1" },
      { kind: "table-row", table: "weapons", key: "fork" },
      { kind: "table-column", table: "weapons", column: "damage" },
      { kind: "table-row", table: "dialogues_ch2", key: "intro-1" },
      { kind: "table-column", table: "dialogues_ch2", column: "speaker" },
      { kind: "table-row", table: "weapons", key: "fork" },
      { kind: "table-column", table: "weapons", column: "damage" },
    ]);
  });

  test("shared row types keep unresolved LoadedTable reads uncertain", async () => {
    const project = createFixtureProject(tempDir, "shared-row-type", {
      "tables/camp.csv": "id,text\nopen,Camp\n",
      "tables/dialogue.csv": "id,text\nopen,Dialogue\n",
      "src/main.ts": `import { defineSubpackageTable, type LoadedTable, type TablesApi } from "@takten/tables";
import { Effect } from "effect";

interface Row { readonly id: string; readonly text: string }
const fields = {
  subpackage: "chapter", schemaHash: "a1", expectedIds: ["open"],
  readRow: (r: import("@takten/assets").DataReader) => ({ id: r.at("id").string(), text: r.at("text").string() }),
};
const camp = defineSubpackageTable<string, Row>({ ...fields, name: "camp", path: "@table/camp.json" });
const dialogue = defineSubpackageTable<string, Row>({ ...fields, name: "dialogue", path: "@table/dialogue.json" });
export const read = (tables: TablesApi) => Effect.gen(function* () {
  const first = yield* tables.load(camp);
  const second = yield* tables["load"](dialogue);
  return [(first.get("open")).text, second.get("open").text];
});
export function readUnknown(loaded: LoadedTable<string, Row>) {
  return loaded.get("open").text;
}
`,
    });
    const snapshot = await runWithLsp(
      project,
      Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
    );
    expect(snapshot.tablesCoverage.camp?.rows).toBe("unknown-code");
    expect(snapshot.tablesCoverage.dialogue?.rows).toBe("unknown-code");
    expect(snapshot.tablesCoverage.weapons).toEqual({ rows: "complete", columns: "complete" });
    expect(snapshot.sites.map(({ target }) => target)).toEqual([
      { kind: "table-row", table: "camp", key: "open" },
      { kind: "table-column", table: "camp", column: "text" },
      { kind: "table-row", table: "dialogue", key: "open" },
      { kind: "table-column", table: "dialogue", column: "text" },
    ]);
  });

  test("projecting a loaded table to get keeps all matching sources protected", async () => {
    const project = createFixtureProject(tempDir, "projected-load", {
      "tables/camp.csv": "id,text\nopen,Camp\n",
      "tables/dialogue.csv": "id,text\nopen,Dialogue\n",
      "src/main.ts": `import { defineSubpackageTable, type LoadedTable, type TablesApi } from "@takten/tables";
import { Effect } from "effect";
interface Line { readonly id: string; readonly text: string }
const fields = {
  subpackage: "chapter", schemaHash: "a1", expectedIds: ["open"],
  readRow: (r: import("@takten/assets").DataReader) => ({ id: r.at("id").string(), text: r.at("text").string() }),
};
const camp = defineSubpackageTable<string, Line>({ ...fields, name: "camp", path: "@table/camp.json" });
const dialogue = defineSubpackageTable<string, Line>({ ...fields, name: "dialogue", path: "@table/dialogue.json" });
export const read = (tables: TablesApi, quest: boolean) => Effect.gen(function* () {
  const a = yield* tables.load(camp);
  const b = yield* tables.load(dialogue);
  const page: Pick<LoadedTable<string, Line>, "get"> = quest ? b : a;
  return page.get("open");
});
`,
    });
    const snapshot = await runWithLsp(
      project,
      Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
    );
    expect(snapshot.tablesCoverage.camp?.rows).toBe("unknown-code");
    expect(snapshot.tablesCoverage.dialogue?.rows).toBe("unknown-code");
    expect(snapshot.tablesCoverage.weapons?.rows).toBe("complete");
    expect(snapshot.tablesCoverage.dialogues_ch2?.rows).toBe("complete");
    expect(
      snapshot.unknownReasons
        .filter((r) => r.kind === "table-escape")
        .map((r) => r.table)
        .sort(),
    ).toEqual(["camp", "dialogue"]);
    expect(snapshot.sites).toEqual([]);
  });

  test("a load projected before yielding or destructuring remains scoped to the loaded table", async () => {
    const project = createFixtureProject(tempDir, "load-handoff", {
      "src/main.ts": `import { type LoadedTable, type TablesApi } from "@takten/tables";
import { dialogues_ch2, type DialogueCh2Row } from "@project/tables";
import { Effect } from "effect";
type Page = Pick<LoadedTable<string, DialogueCh2Row>, "get">;
export const viaCallback = (tables: TablesApi) =>
  Effect.map(tables.load(dialogues_ch2), (page: Page) => page.get("intro-1"));
export const viaBinding = (tables: TablesApi) => Effect.gen(function* () {
  const chapter = yield* tables.load(dialogues_ch2);
  const { get }: Page = chapter;
  return get("intro-2");
});
`,
    });
    const snapshot = await runWithLsp(
      project,
      Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
    );
    expect(snapshot.tablesCoverage.weapons?.rows).toBe("complete");
    expect(snapshot.tablesCoverage.dialogues_ch2?.rows).toBe("unknown-code");
    expect(snapshot.unknownReasons.map((r) => r.location?.line)).toEqual([6, 9]);
  });

  test("an in-memory table with a generated row type does not read managed rows", async () => {
    const project = createFixtureProject(tempDir, "local-preview", {
      "src/main.ts": `import { createLoadedTable } from "@takten/tables";
import type { WeaponRow } from "@project/tables";
export function preview(row: WeaponRow) {
  const local = createLoadedTable("preview", ["example"], [row]);
  return local.get("example").damage;
}
`,
    });
    const snapshot = await runWithLsp(
      project,
      Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
    );
    expect(snapshot.status).toBe("complete");
    expect(snapshot.sites.map(({ target }) => target)).toEqual([
      { kind: "table-column", table: "weapons", column: "damage" },
    ]);
  });

  test("a mapper ID list belongs to the CSV namespace that supplies its rows", async () => {
    const project = createFixtureProject(tempDir, "mapped-key-list", {
      ".takten/tables.ts": 'export * from "./.lsp/tables.lsp";\n',
      ".takten/.lsp/rows.ts": `export interface RowMap { fork: { damage: number } }
export type RowIdTuple = readonly ["fork"];
`,
      ".takten/.lsp/tables.lsp.ts": `import type * as entries from "./rows";
export declare const STARTER_IDS: entries.RowIdTuple;
export interface TablesRowMap { readonly "weapons": entries.RowMap }
`,
      "src/main.ts": `import { STARTER_IDS as options } from "@project/tables";
export const first = options[0];
`,
    });
    const snapshot = await runWithLsp(
      { projectRoot: project, enableContentMapper: false },
      Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
    );
    expect(snapshot.tablesCoverage.weapons?.rows).toBe("unknown-code");
    expect(snapshot.tablesCoverage.dialogues_ch2?.rows).toBe("complete");
  });

  test("a generated mapper declaration identifies row and LoadedTable reads without a descriptor call", async () => {
    const project = createFixtureProject(tempDir, "mapper-row-types", {
      ".takten/tables.ts": 'export * from "./.lsp/tables.lsp";\n',
      ".takten/.lsp/tables.lsp.ts": `import type { SubpackageTableRef } from "@takten/tables";
export interface ChapterRow { readonly speaker: string }
export declare const dialogues_ch2: SubpackageTableRef<string, ChapterRow>;
`,
      "src/main.ts": `import type { LoadedTable } from "@takten/tables";
import type { ChapterRow } from "@project/tables";
export function read(loaded: LoadedTable<string, ChapterRow>) {
  return loaded.get("intro-1").speaker;
}
`,
    });
    const snapshot = await runWithLsp(
      { projectRoot: project, enableContentMapper: false },
      Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
    );
    expect(snapshot.status).toBe("complete");
    expect(snapshot.sites.map(({ target }) => target)).toEqual([
      { kind: "table-row", table: "dialogues_ch2", key: "intro-1" },
      { kind: "table-column", table: "dialogues_ch2", column: "speaker" },
    ]);
  });

  test("a dynamic table selection keeps row coverage uncertain without inventing a table from the variable name", async () => {
    const project = createFixtureProject(tempDir, "dynamic-table-binding", {
      "src/main.ts": `import type { App } from "@takten/core";
import { Tables, type MainTableRef } from "@takten/tables";
import { weapons, type WeaponRow } from "@project/tables";

type DamageTable = MainTableRef<string, Pick<WeaponRow, "damage">>;
export function read(app: App, key: string, other: DamageTable) {
  const source: MainTableRef<string, Pick<WeaponRow, "damage">> = key.startsWith("w") ? weapons : other;
  const tables = app.get(Tables);
  return tables.get(source, key).damage + tables.get(weapons, "fork").damage;
}
`,
    });
    const snapshot = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );

    expect(snapshot.status).toBe("unknown-code");
    expect(snapshot.tablesCoverage["source"]).toBeUndefined();
    expect(snapshot.tablesCoverage["weapons"]?.rows).toBe("unknown-code");
    expect(
      snapshot.unknownReasons.some(
        (reason) => reason.kind === "table-escape" && reason.table === undefined,
      ),
    ).toBe(true);
    expect(
      snapshot.sites.some(
        ({ target }) =>
          target.kind === "table-row" && target.table === "weapons" && target.key === "fork",
      ),
    ).toBe(true);
  });

  test("wrapped default exports keep the selected generated list linked to its source", async () => {
    const project = createFixtureProject(tempDir, "default-ids", {
      "src/forward.ts": `import { WEAPON_IDS } from "@project/tables";
export default (WEAPON_IDS satisfies readonly string[]);
`,
      "src/main.ts": 'import ids from "./forward";\nexport const first = ids[0];\n',
    });
    const snapshot = await runWithLsp(
      project,
      Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
    );
    expect(snapshot.tablesCoverage.weapons?.rows).toBe("unknown-code");
    expect(snapshot.tablesCoverage.dialogues_ch2?.rows).toBe("complete");
    expect(snapshot.unknownReasons).toMatchObject([
      { file: "src/main.ts", kind: "collection-access", table: "weapons" },
    ]);
  });

  test("a widened descriptor keeps both the required list and the explicit read key", async () => {
    const project = createFixtureProject(tempDir, "widened-lists", {
      "tables/copies.csv": "id,text\nfork,Copy\npepper-mill,Spare\n",
      "src/main.ts": `import { defineMainTable, type TableRef, type TablesApi } from "@takten/tables";
import { WEAPON_IDS } from "@project/tables";
interface Row { readonly text: string }
const copies: TableRef<string, Row> = defineMainTable<string, Row>({
  name: "copies", ids: WEAPON_IDS, schemaHash: "a1",
});
const mixed = { expectedIds: ["unused"] };
const plain: TableRef<string, Row> = {
  ...mixed, name: "weapons", kind: "main", keyColumn: "id", keyType: "string", schemaHash: "b1",
  ids: ["fork", "pepper-mill"],
};
export function read(tables: TablesApi) {
  return [tables.get(copies, "fork").text, tables.has(plain, "fork")];
}
`,
    });
    const snapshot = await runWithLsp(
      project,
      Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
    );
    expect(snapshot.tablesCoverage.copies?.rows).toBe("unknown-code");
    expect(snapshot.tablesCoverage.weapons?.rows).toBe("unknown-code");
    expect(snapshot.tablesCoverage.dialogues_ch2?.rows).toBe("complete");
    expect(snapshot.sites.map(({ target }) => target)).toEqual([
      { kind: "table-row", table: "weapons", key: "fork" },
      { kind: "table-row", table: "weapons", key: "pepper-mill" },
      { kind: "table-row", table: "copies", key: "fork" },
      { kind: "table-column", table: "copies", column: "text" },
      { kind: "table-row", table: "weapons", key: "fork" },
    ]);
  });

  test("isLoaded validates handwritten main keys while subpackage status only checks the binding", async () => {
    const project = createFixtureProject(tempDir, "status-keys", {
      "tables/copies.csv": "id,text\nfork,Copy\npepper-mill,Spare\n",
      "src/main.ts": `import { defineMainTable, defineSubpackageTable, type TablesApi } from "@takten/tables";
import { weapons } from "@project/tables";
const ids = ["fork", "pepper-mill"] as const;
const copies = defineMainTable({ name: "copies", ids, schemaHash: "a1" });
const expectedIds = ["intro-1", "intro-2"] as const;
const chapter = defineSubpackageTable({
  name: "dialogues_ch2", expectedIds, schemaHash: "b1",
  subpackage: "chapter", path: "@table/dialogues_ch2.json",
  readRow: r => ({ id: r.at("id").string() }),
});
export function ready(tables: TablesApi, preferMain: boolean) {
  return [tables.isLoaded(copies), tables.isLoaded(chapter), tables.isLoaded(weapons),
    tables.isLoaded(preferMain ? weapons : chapter)];
}
`,
    });
    const snapshot = await runWithLsp(
      project,
      Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
    );
    expect(snapshot.tablesCoverage.copies?.rows).toBe("unknown-code");
    expect(snapshot.tablesCoverage.weapons?.rows).toBe("complete");
    expect(snapshot.tablesCoverage.dialogues_ch2?.rows).toBe("complete");
    expect(snapshot.unknownReasons).toMatchObject([
      { file: "src/main.ts", kind: "collection-access", table: "copies" },
    ]);
  });

  test("loaded table choices retain every source when the checker collapses identical shapes", async () => {
    const project = createFixtureProject(tempDir, "loaded-choice", {
      ".takten/tables.ts": `import { defineSubpackageTable } from "@takten/tables";
export type StoryId = "open" | "end";
export type CampId = "open" | "end";
export interface StoryRow { readonly id: StoryId; readonly text: string }
export interface CampRow { readonly id: CampId; readonly text: string }
const fields = {
  subpackage: "chapter", schemaHash: "a1", expectedIds: ["open", "end"] as const,
  readRow: (r: import("@takten/assets").DataReader) => ({
    id: r.at("id").oneOf(["open", "end"] as const), text: r.at("text").string(),
  }),
};
export const story = defineSubpackageTable<StoryId, StoryRow>({ ...fields, name: "story", path: "@table/story.json" });
export const camp = defineSubpackageTable<CampId, CampRow>({ ...fields, name: "camp", path: "@table/camp.json" });
`,
      "tables/camp.csv": "id,text\nopen,Camp\nend,Done\n",
      "tables/story.csv": "id,text\nopen,Story\nend,Done\n",
      "src/ids.ts": `import type { CampId, StoryId } from "@project/tables";
type Either = StoryId | CampId;
export const key: Either = "open";
export const free: string | StoryId = "open";
export function read(): StoryId | CampId { return "open"; }
const accept = (value: CampId | StoryId) => value;
export const value = accept("open");
`,
      "src/main.ts": `import { Effect } from "effect";
import type { LoadedTable, TablesApi } from "@takten/tables";
import * as db from "@project/tables";

export const play = (tables: TablesApi, quest: boolean) => Effect.gen(function* () {
  const story = yield* tables.load(db["story"]);
  const home = yield* tables.load(db["camp"]);
  const selected = quest ? story : home;
  const maybe = quest ? story : undefined;
  const row = selected.get("open");
  const { tryGet } = quest ? story : home;
  return [
    row.text, tryGet("open")?.text,
    (quest ? story : home).tryGet("open")?.text,
    (maybe ?? home).get("open").text,
    (quest ? home : story).all.length,
    (quest ? story : home).byId.open.text,
  ];
});
export function read(arg: LoadedTable<db.StoryId, db.StoryRow> | LoadedTable<db.CampId, db.CampRow>) {
  return arg.get("open").text;
}
export const projectChoice = (tables: TablesApi, quest: boolean) => Effect.gen(function* () {
  const a = yield* tables.load(db.story);
  const b = yield* tables.load(db.camp);
  const page: Pick<LoadedTable<db.CampId, db.CampRow>, "get"> = quest ? a : b;
  const view: { get(key: db.CampId): db.CampRow } = quest ? a : b;
  const { get } = quest ? a : b;
  return [
    page.get("open").text, get("open").text, view.get("open").text,
    (quest ? a : b)["byId"]["open"].text,
    tables.byId(quest ? db.camp : db.story).open.text,
    tables.all(quest ? db.camp : db.story)[0]?.text,
  ];
});
export function readUnion(arg: LoadedTable<string, db.StoryRow | db.CampRow>) {
  return arg.get("open").text;
}
export const deferred = (tables: TablesApi, quest: boolean) => Effect.gen(function* () {
  const task = quest ? tables.load(db.story) : tables.load(db.camp);
  const page = yield* task;
  return page.get("open").text;
});
export const projections = (tables: TablesApi, quest: boolean) => Effect.gen(function* () {
  const story = yield* tables.load(db.story);
  const home = yield* tables.load(db.camp);
  const { byId, all } = quest ? story : home;
  const choose = () => quest ? story : home;
  const view: { get(key: db.CampId): { text: string } } = quest ? story : home;
  const selected = (quest ? db.story : false) || db.camp;
  const lookup = view.get;
  const entries = tables.byId(selected);
  return [byId.open.text, all[0]?.text, choose().get("open").text, view.get("open").text,
    tables.get(selected, "open").text, entries.open.text, lookup("open").text];
});
`,
    });
    const snapshot = await runWithLsp(
      project,
      Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
    );
    expect(snapshot.tablesCoverage.weapons?.rows).toBe("complete");
    expect(snapshot.tablesCoverage.dialogues_ch2?.rows).toBe("complete");
    for (const table of ["story", "camp"]) {
      expect(snapshot.tablesCoverage[table]?.rows).toBe("unknown-code");
      const lines = snapshot.unknownReasons
        .filter((reason) => reason.scope === "table-rows" && reason.table === table)
        .map((reason) => reason.location?.line);
      expect(lines).toEqual(expect.arrayContaining([10, 11, 14, 15, 16, 17, 21, 37, 42]));
    }
    expect(
      snapshot.sites.map((s) => [s.location.file, s.location.line, s.target, s.confidence]),
    ).toEqual(
      [3, 5, 7].flatMap((line) =>
        ["camp", "story"].map((table) => [
          "src/ids.ts",
          line,
          { kind: "table-row", table, key: "open" },
          "possible",
        ]),
      ),
    );
  });

  test("choosing a loaded table or a preview protects just the managed alternative", async () => {
    const project = createFixtureProject(tempDir, "preview-choice", {
      "src/main.ts": `import { Effect } from "effect";
import type { LoadedTable, TablesApi } from "@takten/tables";
import { dialogues_ch2, type DialogueCh2Row } from "@project/tables";

export const read = (tables: TablesApi, quest: boolean) => Effect.gen(function* () {
  const chapter = yield* tables.load(dialogues_ch2);
  const page: LoadedTable<string, DialogueCh2Row> = chapter;
  const preview = { get: (id: string) => ({ speaker: "offline" }) };
  return (quest ? page : preview).get("intro-1").speaker;
});
`,
    });
    const snapshot = await runWithLsp(
      project,
      Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
    );
    expect(snapshot.tablesCoverage.dialogues_ch2?.rows).toBe("unknown-code");
    expect(snapshot.tablesCoverage.weapons?.rows).toBe("complete");
    expect(snapshot.unknownReasons).toMatchObject([
      { file: "src/main.ts", table: "dialogues_ch2", kind: "table-escape", location: { line: 9 } },
    ]);
    expect(snapshot.sites).toEqual([]);
  });

  test("a bounded descriptor choice only blocks its candidates and preserves direct key navigation", async () => {
    const project = createFixtureProject(tempDir, "descriptor-choice", {
      "tables/copies.csv": "id,damage\nfork,7\npepper-mill,9\n",
      "src/main.ts": `import { defineMainTable, type MainTableRef, type TablesApi } from "@takten/tables";
import { weapons, type WeaponId, type WeaponRow } from "@project/tables";
type Damage = Pick<WeaponRow, "damage">;
const copies = defineMainTable<WeaponId, Damage>({
  name: "copies", schemaHash: "a1", ids: ["fork", "pepper-mill"],
});
export function read(tables: TablesApi, quest: boolean) {
  const source: MainTableRef<WeaponId, Damage> = quest ? weapons : copies;
  const row = tables.get(source, "fork");
  return [
    row.damage,
    tables.get(weapons, "fork").damage,
    tables.get(copies, quest ? "fork" : "pepper-mill").damage,
    tables.tryGet((quest ? copies : undefined) ?? weapons, "fork"),
  ];
}
`,
    });
    const snapshot = await runWithLsp(
      project,
      Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
    );
    expect(snapshot.tablesCoverage.weapons?.rows).toBe("unknown-code");
    expect(snapshot.tablesCoverage.copies?.rows).toBe("unknown-code");
    expect(snapshot.tablesCoverage.dialogues_ch2?.rows).toBe("complete");
    expect(snapshot.unknownReasons.every((reason) => reason.table !== undefined)).toBe(true);
    expect(snapshot.sites.filter((s) => s.location.line === 5).map((s) => s.target)).toEqual([
      { kind: "table-row", table: "copies", key: "fork" },
      { kind: "table-row", table: "weapons", key: "fork" },
      { kind: "table-row", table: "copies", key: "pepper-mill" },
      { kind: "table-row", table: "weapons", key: "pepper-mill" },
    ]);
    const reads = snapshot.sites.filter(
      (s) => s.location.line > 7 && s.target.kind === "table-row",
    );
    expect(reads.map((s) => [s.location.line, s.confidence, s.target])).toEqual([
      [12, "confirmed", { kind: "table-row", table: "weapons", key: "fork" }],
      [13, "possible", { kind: "table-row", table: "copies", key: "fork" }],
      [13, "possible", { kind: "table-row", table: "copies", key: "pepper-mill" }],
      [13, "confirmed", { kind: "table-row", table: "weapons", key: "fork" }],
      [13, "confirmed", { kind: "table-row", table: "weapons", key: "pepper-mill" }],
    ]);
    expect(snapshot.sites.some((s) => s.location.line === 11)).toBe(false);
  });

  test("explicit ID arguments stay protected when a projected reader is supplied by its caller", async () => {
    const project = createFixtureProject(tempDir, "supplied-reader", {
      "src/main.ts": `import type { LoadedTable } from "@takten/tables";
import type { DialogueCh2Id, DialogueCh2Row } from "@project/tables";
import { Effect } from "effect";
type Reader = Pick<LoadedTable<DialogueCh2Id, DialogueCh2Row>, "get">;
export function read(page: Reader) {
  return page.get("intro-1").speaker;
}
export const deferred = (effect: Effect.Effect<LoadedTable<string, DialogueCh2Row>>) =>
  Effect.gen(function* () {
    const page = yield* effect;
    return page.get("intro-2").speaker;
  });
`,
    });
    const snapshot = await runWithLsp(
      project,
      Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
    );
    expect(snapshot.sites.map((site) => site.target)).toEqual([
      { kind: "table-row", table: "dialogues_ch2", key: "intro-1" },
      { kind: "table-column", table: "dialogues_ch2", column: "speaker" },
      { kind: "table-row", table: "dialogues_ch2", key: "intro-2" },
      { kind: "table-column", table: "dialogues_ch2", column: "speaker" },
    ]);
    expect(snapshot.tablesCoverage.weapons?.rows).toBe("complete");
  });

  test("only actual alternatives affect row coverage for aliases and asserted ID unions", async () => {
    const project = createFixtureProject(tempDir, "alias-branches", {
      "tables/unused.csv": "id,text\nx,Unused\n",
      "src/main.ts": `import type { TablesApi } from "@takten/tables";
import { weapons, type WeaponId, type DialogueCh2Id } from "@project/tables";
export function read(tables: TablesApi, quest: boolean, raw: string) {
  const equipped = quest ? weapons : weapons;
  const direct = tables.get(quest ? weapons : weapons, "fork");
  const same = tables.get(equipped, "pepper-mill");
  return [same, direct, raw as (WeaponId | DialogueCh2Id)];
}
`,
    });
    const snapshot = await runWithLsp(
      project,
      Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
    );
    expect(snapshot.unknownReasons.map((reason) => [reason.kind, reason.table]).sort()).toEqual([
      ["type-assertion", "dialogues_ch2"],
      ["type-assertion", "weapons"],
    ]);
    expect(snapshot.tablesCoverage.unused?.rows).toBe("complete");
    expect(snapshot.sites.map(({ confidence, target }) => [confidence, target])).toEqual([
      ["confirmed", { kind: "table-row", table: "weapons", key: "fork" }],
      ["confirmed", { kind: "table-row", table: "weapons", key: "pepper-mill" }],
    ]);
  });

  test("only direct reads of a local descriptor choice keep its possible tables bounded", async () => {
    const project = createFixtureProject(tempDir, "plain-choice", {
      "tables/copies.csv": "id,damage\nfork,8\n",
      "src/main.ts": `import type { MainTableRef, TablesApi } from "@takten/tables";
import type { WeaponRow } from "@project/tables";
type Entry = MainTableRef<string, Pick<WeaponRow,"damage">>;
const base = {kind:"main",keyColumn:"id",keyType:"string",schemaHash:"a1",ids:["fork"]} as const;
export function read(tables: TablesApi, quest: boolean) {
  const first: Entry = {...base, name:"weapons"};
  const second: Entry = {...base, name:"copies"};
  const selected = quest ? first : second;
  const page = selected;
  return tables.get(page, "fork").damage;
}
`,
    });
    const snapshot = await runWithLsp(
      project,
      Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
    );
    expect(snapshot.tablesCoverage.weapons?.rows).toBe("unknown-code");
    expect(snapshot.tablesCoverage.copies?.rows).toBe("unknown-code");
    expect(snapshot.tablesCoverage.dialogues_ch2?.rows).toBe("complete");
    expect(snapshot.unknownReasons.every((reason) => reason.table !== undefined)).toBe(true);
    expect(snapshot.sites).toEqual([]);
  });

  test("a contextual ID union keeps its declared source without claiming unrelated string literals", async () => {
    const project = createFixtureProject(tempDir, "optional-table-ids", {
      "src/main.ts": `import type { WeaponId } from "@project/tables";
type OptionalId = WeaponId | "";
export function selected(enabled: boolean): WeaponId | "" {
  return enabled ? "fork" : "";
}
const describe = (key: OptionalId) => key;
export const other = describe("pepper-mill");
export function unrelated(): "fork" | "pepper-mill" | "" {
  return "fork";
}
`,
    });
    const snapshot = await runWithLsp(
      project,
      Effect.flatMap(ProjectLsp, (lsp) => lsp.scanCodeReferences()),
    );
    expect(snapshot.status).toBe("complete");
    expect(
      snapshot.sites.map((site) => [site.location.line, site.confidence, site.target]),
    ).toEqual([
      [4, "confirmed", { kind: "table-row", table: "weapons", key: "fork" }],
      [7, "confirmed", { kind: "table-row", table: "weapons", key: "pepper-mill" }],
    ]);
  });

  test("scans closed table, column, LoadedTable, i18n, setMessage, and TextApi.message refs with complete coverage", async () => {
    // Reuses real textPlugin({ messages }) + i18nPlugin + setMessage + app.get(Text).message wiring
    // from packages/features/text/src/messages.test.ts:29-40.
    const project = createFixtureProject(tempDir, "closed-complete", {
      "src/main.ts": `import type { EntityId } from "@takten/ecs";
import { assetsPlugin } from "@takten/assets";
import { createApp, type App } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { defineI18n, i18nPlugin } from "@takten/i18n";
import { Tables } from "@takten/tables";
import {
  Text,
  Text2D,
  Typewriter,
  fixedGlyphs,
  setMessage,
  textPlugin,
} from "@takten/text";
import type { MessageKey, MessageParamsMap } from "@project/messages";
import { dialogues_ch2, weapons, type WeaponId } from "@project/tables";
import { Effect } from "effect";

const Texts = defineI18n<MessageParamsMap>()({
  source: "en",
  catalog: {
    "npc.greet": ["Welcome back to the nest, ", [1, "name"], "!"],
    "weapon.fork.name": "Fork",
    "weapon.pepper.name": "Pepper Mill",
    "hud.eggs": [[1, "count"], " eggs"],
  },
  locales: { zh: "zh.json" },
});

const PICK = ["fork", "pepper-mill"] as const;
const MAP = { starter: "fork", heavy: "pepper-mill" } as const;

export function runAll(cond: boolean, idx: number, app: App, e: EntityId) {
  const wired = buildTestApp(
    createApp({ rollback: true, deterministic: true, maxEntities: 64 })
      .use(assetsPlugin)
      .use(textPlugin({ glyphs: fixedGlyphs, messages: Texts }))
      .use(i18nPlugin(Texts)),
  );
  wired.world.add(e, Text2D, { visibleRatio: 0 });
  wired.world.add(e, Typewriter, { duration: 1 });
  setMessage(wired.world, e, "npc.greet", { name: "蛋蛋" });
  const greeting = wired.get(Text).message("npc.greet", { name: "蛋蛋" });

  const i18n = app.get(Texts);
  const label = i18n.t("weapon.fork.name");
  const countText = i18n.message("hud.eggs", { count: 3 });
  const altMsg = i18n.t(cond ? "weapon.fork.name" : "weapon.pepper.name");

  const tables = app.get(Tables);
  const direct = tables.get(weapons, "pepper-mill");
  const propRow = tables.byId(weapons).fork;
  const dmg = tables.byId(weapons).fork.damage;
  const { attack, cooldown: cd } = direct;
  const crit = direct["crit_chance"];

  const localAlias = "fork";
  const fromConst = tables.get(weapons, localAlias satisfies WeaponId);
  const fromMap = tables.byId(weapons)[MAP.starter];
  const fromArray = tables.get(weapons, PICK[idx]!);
  for (const id of PICK) {
    tables.get(weapons, id);
  }
  const preferred: WeaponId = "fork";
  const keyHint: MessageKey = "hud.eggs";

  return { greeting, label, countText, altMsg, propRow, dmg, attack, cd, crit, fromConst, fromMap, fromArray, preferred, keyHint };
}

export const loadChapter2 = (app: App) =>
  Effect.gen(function* () {
    const tables = app.get(Tables);
    const loaded = yield* tables.load(dialogues_ch2);
    const first = loaded.get("intro-1");
    const secondSpeaker = loaded.byId["intro-2"].speaker;
    return { first, secondSpeaker };
  });
`,
    });

    const snapshot = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        // Remove the non-null `!` on PICK[idx]! to test pure numeric index below separately;
        // Wait: PICK[idx]! has NonNullExpression — let's check what happens!
        return yield* lsp.scanCodeReferences();
      }),
    );

    // Wait: `PICK[idx]!` intentionally used `!`, which breaks provenance in our test above!
    // Verify that `PICK[idx]!` actually got caught as unclosed-expression!
    expect(snapshot.tablesCoverage["weapons"]?.rows).toBe("unknown-code");
    expect(
      snapshot.unknownReasons.some(
        (r) =>
          r.scope === "table-rows" && r.table === "weapons" && r.kind === "unclosed-expression",
      ),
    ).toBe(true);
    // Meanwhile messages and dialogues_ch2 and weapons.columns MUST remain completely clean!
    expect(snapshot.messagesCoverage).toBe("complete");
    expect(snapshot.tablesCoverage["weapons"]?.columns).toBe("complete");
    expect(snapshot.tablesCoverage["dialogues_ch2"]).toEqual({
      rows: "complete",
      columns: "complete",
    });

    // Check confirmed references
    const hasSite = (
      target: TsCodeRefSnapshot["sites"][number]["target"],
      conf: "confirmed" | "possible",
    ) =>
      snapshot.sites.some(
        (s) => JSON.stringify(s.target) === JSON.stringify(target) && s.confidence === conf,
      );

    expect(hasSite({ kind: "message", key: "npc.greet" }, "confirmed")).toBe(true);
    expect(hasSite({ kind: "message", key: "weapon.fork.name" }, "confirmed")).toBe(true);
    expect(hasSite({ kind: "message", key: "hud.eggs" }, "confirmed")).toBe(true);
    expect(hasSite({ kind: "message", key: "weapon.pepper.name" }, "possible")).toBe(true);
    expect(hasSite({ kind: "table-row", table: "weapons", key: "pepper-mill" }, "confirmed")).toBe(
      true,
    );
    expect(hasSite({ kind: "table-row", table: "weapons", key: "fork" }, "confirmed")).toBe(true);
    expect(hasSite({ kind: "table-column", table: "weapons", column: "damage" }, "confirmed")).toBe(
      true,
    );
    expect(hasSite({ kind: "table-column", table: "weapons", column: "attack" }, "confirmed")).toBe(
      true,
    );
    expect(
      hasSite({ kind: "table-column", table: "weapons", column: "cooldown" }, "confirmed"),
    ).toBe(true);
    expect(
      hasSite({ kind: "table-column", table: "weapons", column: "crit_chance" }, "confirmed"),
    ).toBe(true);
    expect(
      hasSite({ kind: "table-row", table: "dialogues_ch2", key: "intro-1" }, "confirmed"),
    ).toBe(true);
    expect(
      hasSite({ kind: "table-row", table: "dialogues_ch2", key: "intro-2" }, "confirmed"),
    ).toBe(true);
    expect(
      hasSite({ kind: "table-column", table: "dialogues_ch2", column: "speaker" }, "confirmed"),
    ).toBe(true);

    // Verify TextApi.message AND setMessage were BOTH recorded at distinct locations for "npc.greet"
    const npcGreetSites = snapshot.sites.filter(
      (s) =>
        s.target.kind === "message" && s.target.key === "npc.greet" && s.confidence === "confirmed",
    );
    expect(npcGreetSites.length).toBeGreaterThanOrEqual(2);
  });

  test("pure closed provenance (as const array/object, pure const chain, conditional, satisfies) stays complete", async () => {
    const project = createFixtureProject(tempDir, "pure-closed", {
      "src/main.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons, type WeaponId } from "@project/tables";

const PICK = ["fork", "pepper-mill"] as const;
const MAP = { a: "fork", b: "pepper-mill" } as const;

export function readClosed(app: App, cond: boolean) {
  const tables = app.get(Tables);
  const alias = "fork";
  const a = tables.get(weapons, alias satisfies WeaponId);
  const b = tables.byId(weapons).fork.damage;
  const c = tables.byId(weapons)[MAP.b];
  const d = tables.get(weapons, PICK[0]);
  const e = tables.get(weapons, cond ? "fork" : "pepper-mill");
  for (const id of PICK) {
    tables.get(weapons, id);
  }
  return { a, b, c, d, e };
}
`,
    });

    const snapshot = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );

    expect(snapshot.status).toBe("complete");
    expect(snapshot.messagesCoverage).toBe("complete");
    expect(snapshot.tablesCoverage["weapons"]).toEqual({ rows: "complete", columns: "complete" });
    expect(snapshot.unknownReasons).toEqual([]);
  });

  test("JS source file downgrades all tables and messages to unknown-code", async () => {
    const project = createFixtureProject(tempDir, "has-js-file", {
      "src/main.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons } from "@project/tables";
import "./legacy.mjs";
export const dmg = (app: App) => app.get(Tables).byId(weapons).fork.damage;
`,
      "src/legacy.mjs": `export const helper = (x) => x;\n`,
    });

    const snapshot = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );

    expect(snapshot.status).toBe("unknown-code");
    expect(snapshot.messagesCoverage).toBe("unknown-code");
    expect(snapshot.tablesCoverage["weapons"]).toEqual({
      rows: "unknown-code",
      columns: "unknown-code",
    });
    expect(snapshot.tablesCoverage["dialogues_ch2"]).toEqual({
      rows: "unknown-code",
      columns: "unknown-code",
    });
    expect(
      snapshot.unknownReasons.some(
        (r) => r.scope === "all" && r.kind === "js-file" && r.file === "src/legacy.mjs",
      ),
    ).toBe(true);
    expect(snapshot.fileHashes["src/legacy.mjs"]).toBe(
      hashSourceText(`export const helper = (x) => x;\n`),
    );
  });

  test("function return narrowing fails positive provenance while keeping display possible ref", async () => {
    const project = createFixtureProject(tempDir, "fn-return-narrowing", {
      "src/main.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons } from "@project/tables";

function readId(raw: string): "fork" {
  return JSON.parse(raw);
}

export function lookup(app: App, raw: string) {
  return app.get(Tables).byId(weapons)[readId(raw)].damage;
}
`,
    });

    const snapshot = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );

    expect(snapshot.status).toBe("unknown-code");
    expect(snapshot.tablesCoverage["weapons"]?.rows).toBe("unknown-code");
    expect(snapshot.tablesCoverage["weapons"]?.columns).toBe("complete");
    expect(snapshot.messagesCoverage).toBe("complete");
    expect(
      snapshot.unknownReasons.some(
        (r) =>
          r.scope === "table-rows" && r.table === "weapons" && r.kind === "unclosed-expression",
      ),
    ).toBe(true);
    // Display-only type inference still records a `possible` ref to "fork"
    expect(
      snapshot.sites.some(
        (s) =>
          s.target.kind === "table-row" &&
          s.target.table === "weapons" &&
          s.target.key === "fork" &&
          s.confidence === "possible",
      ),
    ).toBe(true);
    // Column read `.damage` still recorded as confirmed
    expect(
      snapshot.sites.some(
        (s) =>
          s.target.kind === "table-column" &&
          s.target.table === "weapons" &&
          s.target.column === "damage" &&
          s.confidence === "confirmed",
      ),
    ).toBe(true);
  });

  test("unclosed template parameter expands possible display refs, flags missing keys, and marks unknown-code", async () => {
    const project = createFixtureProject(tempDir, "template-param", {
      "src/main.ts": `import type { App } from "@takten/core";
import { defineI18n } from "@takten/i18n";
import type { WeaponId } from "@project/tables";

const Texts = defineI18n({
  source: "en",
  catalog: {
    "item.fork.name": "Fork",
    "floor.1.title": "Floor 1",
    "floor.2.title": "Floor 2",
  },
  locales: {},
});

export function show(app: App, id: WeaponId, depth: number) {
  const i18n = app.get(Texts);
  const a = i18n.message(\`item.\${id}.name\`);
  const b = i18n.message(\`floor.\${depth}.title\`);
  return a + b;
}
`,
    });

    const snapshot = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );

    expect(snapshot.messagesCoverage).toBe("unknown-code");
    expect(snapshot.tablesCoverage["weapons"]).toEqual({ rows: "complete", columns: "complete" });
    // `item.fork.name` exists in catalog -> possible site
    expect(
      snapshot.sites.some(
        (s) =>
          s.target.kind === "message" &&
          s.target.key === "item.fork.name" &&
          s.confidence === "possible",
      ),
    ).toBe(true);
    // `item.pepper-mill.name` does NOT exist in catalog -> missingMessageKeys warning!
    expect(snapshot.missingMessageKeys.some((m) => m.key === "item.pepper-mill.name")).toBe(true);
    // Prefix/suffix conservative pattern matches floor.1.title and floor.2.title
    expect(
      snapshot.sites.some(
        (s) =>
          s.target.kind === "message" &&
          s.target.key === "floor.1.title" &&
          s.confidence === "possible",
      ),
    ).toBe(true);
    expect(
      snapshot.sites.some(
        (s) =>
          s.target.kind === "message" &&
          s.target.key === "floor.2.title" &&
          s.confidence === "possible",
      ),
    ).toBe(true);
  });

  test("method unbinding and table descriptor / collection escapes downgrade the affected scope", async () => {
    const project = createFixtureProject(tempDir, "escapes", {
      "src/i18nEscape.ts": `import type { App } from "@takten/core";
import { defineI18n } from "@takten/i18n";
import { Text, setMessage } from "@takten/text";

const Texts = defineI18n({
  source: "en",
  catalog: { "npc.greet": "Hi" },
  locales: {},
});

export function unbindAll(app: App) {
  const render = app.get(Texts).message;
  const { t } = app.get(Texts);
  const textMsg = app.get(Text).message;
  const sm = setMessage;
  return { render, t, textMsg, sm };
}
`,
      "src/tableEscape.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons, type WeaponRow } from "@project/tables";

function takeAny(_x: unknown) {}

export function escapeTable(app: App, dynCol: keyof WeaponRow) {
  const tables = app.get(Tables);
  const map = tables.byId(weapons);
  takeAny(weapons);
  const row = tables.get(weapons, "fork");
  const val = row[dynCol];
  return { map, val };
}
`,
    });

    const snapshot = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );

    expect(snapshot.messagesCoverage).toBe("unknown-code");
    const msgEscapes = snapshot.unknownReasons.filter(
      (r) => r.scope === "messages" && r.kind === "method-escape",
    );
    // All 4 method unbindings caught: i18n.message, destructured { t }, TextApi.message, setMessage
    expect(msgEscapes.length).toBeGreaterThanOrEqual(4);

    // weapons rows escaped (byId assigned to var + descriptor passed to fn), weapons columns dynamic
    expect(snapshot.tablesCoverage["weapons"]).toEqual({
      rows: "unknown-code",
      columns: "unknown-code",
    });
    expect(
      snapshot.unknownReasons.some(
        (r) => r.scope === "table-rows" && r.table === "weapons" && r.kind === "table-escape",
      ),
    ).toBe(true);
    // dialogues_ch2 was untouched -> stays complete!
    expect(snapshot.tablesCoverage["dialogues_ch2"]).toEqual({
      rows: "complete",
      columns: "complete",
    });
  });

  test("tables.get / tables.byId unbinding downgrades all tables rows while keeping messages complete", async () => {
    const project = createFixtureProject(tempDir, "tables-method-unbind", {
      "src/main.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";

export function unbindTables(app: App) {
  const tables = app.get(Tables);
  const get = tables.get;
  return get;
}
`,
    });

    const snapshot = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );

    expect(snapshot.messagesCoverage).toBe("complete");
    expect(snapshot.tablesCoverage["weapons"]).toEqual({
      rows: "unknown-code",
      columns: "complete",
    });
    expect(snapshot.tablesCoverage["dialogues_ch2"]).toEqual({
      rows: "unknown-code",
      columns: "complete",
    });
    expect(
      snapshot.unknownReasons.some(
        (r) => r.scope === "table-rows" && r.table === undefined && r.kind === "method-escape",
      ),
    ).toBe(true);
  });

  test("fileHashes validation catches modified, newly created (50ms window), and unreadable files", async () => {
    const declaration = "export declare const label: string;";
    const project = createFixtureProject(tempDir, "freshness-check", {
      "src/main.d.ts": declaration,
      "src/main.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons } from "@project/tables";

export const readFork = (app: App) => app.get(Tables).byId(weapons).fork.damage;
`,
    });

    const outcome = await runWithLsp(
      { projectRoot: project, enableReferenceScanning: true, referenceScanDebounceMs: 20 },
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const initial = yield* lsp.scanCodeReferences();
        const fresh1 = yield* lsp.verifyCodeReferencesFresh();

        // A sibling implementation shadows this declaration in the TypeScript program.
        const declarationPath = join(project, "src/main.d.ts");
        writeFileSync(declarationPath, "export declare const label: number;");

        // 1. Modify an existing TS file on disk WITHOUT notifying LSP (simulates stale AST behind disk edit)
        const mainPath = join(project, "src/main.ts");
        writeFileSync(
          mainPath,
          `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons } from "@project/tables";

export const readBoth = (app: App) =>
  app.get(Tables).byId(weapons).fork.damage + app.get(Tables).get(weapons, "pepper-mill").damage;
`,
        );
        const afterEdit = yield* lsp.verifyCodeReferencesFresh();
        writeFileSync(declarationPath, declaration);

        // Notify LSP and rescan -> fresh again and sees new reference
        yield* lsp.notifyFilesChanged([{ file: "src/main.ts", kind: "changed" }]);
        const rescanned = yield* waitForSnapshot((s) => s.status === "complete");
        const fresh2 = yield* lsp.verifyCodeReferencesFresh();

        // 2. Create a brand-new TS file on disk inside the 50ms window BEFORE watcher notifies LSP
        const extraPath = join(project, "src/sneaky.ts");
        writeFileSync(
          extraPath,
          `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons } from "@project/tables";
export const extra = (app: App) => app.get(Tables).get(weapons, "pepper-mill");
`,
        );
        const afterNewFile = yield* lsp.verifyCodeReferencesFresh();

        // Clean up new file and check unreadable directory detection
        rmSync(extraPath);
        yield* lsp.notifyFilesChanged([{ file: "src/sneaky.ts", kind: "deleted" }]);
        yield* waitForSnapshot((s) => s.status === "complete");

        const lockedDir = join(project, "src/locked");
        mkdirSync(lockedDir);
        chmodSync(lockedDir, 0o000);
        let afterUnreadable;
        try {
          afterUnreadable = yield* lsp.verifyCodeReferencesFresh();
        } finally {
          chmodSync(lockedDir, 0o755);
          rmSync(lockedDir, { recursive: true, force: true });
        }

        return { initial, fresh1, afterEdit, rescanned, fresh2, afterNewFile, afterUnreadable };
      }),
    );

    expect(outcome.initial.status).toBe("complete");
    expect(outcome.initial.fileHashes["src/main.ts"]).toBeDefined();
    expect(outcome.initial.fileHashes["tables/weapons.csv"]).toBeDefined();
    expect(outcome.initial.fileHashes["locales/zh-CN.messages"]).toBeDefined();
    expect(outcome.initial.fileHashes["takten.json"]).toBeDefined();
    expect(outcome.initial.fileHashes[".takten/tables.ts"]).toBeDefined();
    expect(outcome.initial.fileHashes[".takten/messages.ts"]).toBeDefined();
    expect(outcome.fresh1.fresh).toBe(true);

    expect(outcome.afterEdit.fresh).toBe(false);
    if (!outcome.afterEdit.fresh) {
      expect(outcome.afterEdit.status).toBe("stale");
      expect(outcome.afterEdit.changedFiles).toEqual(["src/main.d.ts", "src/main.ts"]);
    }

    expect(outcome.fresh2).toEqual({
      fresh: true,
      revision: outcome.rescanned.revision,
      epoch: outcome.rescanned.epoch,
      fileHashes: outcome.rescanned.fileHashes,
    });
    expect(
      outcome.rescanned.sites.some(
        (s) =>
          s.target.kind === "table-row" &&
          s.target.table === "weapons" &&
          s.target.key === "pepper-mill" &&
          s.confidence === "confirmed",
      ),
    ).toBe(true);

    expect(outcome.afterNewFile.fresh).toBe(false);
    if (!outcome.afterNewFile.fresh) {
      expect(outcome.afterNewFile.status).toBe("stale");
      expect(outcome.afterNewFile.addedFiles).toEqual(["src/sneaky.ts"]);
    }

    expect(outcome.afterUnreadable.fresh).toBe(false);
    if (!outcome.afterUnreadable.fresh) {
      expect(outcome.afterUnreadable.status).toBe("stale");
      expect(outcome.afterUnreadable.unreadablePaths).toContain("src/locked");
    }
  });

  test("empty saves never trigger stale, sync tickets prevent premature complete, and LSP restart invalidates orphaned tickets via monotonic epoch", async () => {
    const project = createFixtureProject(tempDir, "tickets-and-restart", {
      "src/main.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons } from "@project/tables";

export const readFork = (app: App) => app.get(Tables).byId(weapons).fork.damage;
`,
    });

    const outcome = await runWithLsp(
      {
        projectRoot: project,
        enableReferenceScanning: true,
        referenceScanDebounceMs: 30,
        restartBaseDelayMs: 40,
      },
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const first = yield* waitForSnapshot((s) => s.status === "complete");

        // 1. Empty save (no changed files) must NOT mark stale or bump revision
        yield* lsp.notifyFilesChanged([]);
        const afterEmpty = yield* SubscriptionRef.get(lsp.codeReferences);

        // 2. Open two overlapping Scope-managed tickets -> status is stale until BOTH release
        const scope1 = yield* Scope.make();
        const scope2 = yield* Scope.make();
        const t1 = yield* lsp.acquireSyncBatch().pipe(Scope.provide(scope1));
        const t2 = yield* lsp.acquireSyncBatch().pipe(Scope.provide(scope2));
        const whileHeld = yield* SubscriptionRef.get(lsp.codeReferences);
        const freshWhileHeld = yield* lsp.verifyCodeReferencesFresh();
        // Calling scanCodeReferences while a ticket is held must NOT publish complete
        const scanWhileHeld = yield* lsp.scanCodeReferences();

        // Release t1 twice (idempotent) + close scope1 -> still stale because t2 is open
        yield* t1.release();
        yield* t1.release();
        yield* Scope.close(scope1, Exit.void);
        const afterT1 = yield* SubscriptionRef.get(lsp.codeReferences);

        // Close scope2 -> releases t2 automatically, debounced background scan runs to complete
        yield* Scope.close(scope2, Exit.void);
        const afterT2 = yield* waitForSnapshot(
          (s) => s.status === "complete" && s.revision >= t2.revision,
        );

        // 3. Orphaned ticket (scope stays open) across LSP restart:
        //    restarting LSP must increment epoch, drop old ticket, rescan cleanly, and never deadlock!
        const orphanScope = yield* Scope.make();
        const orphaned = yield* lsp.acquireSyncBatch().pipe(Scope.provide(orphanScope));
        const staleBeforeKill = yield* SubscriptionRef.get(lsp.codeReferences);
        const pidBeforeKill = yield* lsp.currentPid();
        if (pidBeforeKill !== null) {
          process.kill(pidBeforeKill, "SIGKILL");
          for (let i = 0; i < 400 && (yield* lsp.currentPid()) === pidBeforeKill; i++) {
            yield* Effect.promise(() => Bun.sleep(10));
          }
        }

        // Wait for successor LSP to come up and complete its automatic rescan
        const afterRestart = yield* waitForSnapshot(
          (s) => s.status === "complete" && s.epoch > orphaned.epoch,
        );

        // Closing the obsolete scope from the previous epoch must be a harmless no-op
        yield* Scope.close(orphanScope, Exit.void);
        const afterOldRelease = yield* SubscriptionRef.get(lsp.codeReferences);

        return {
          first,
          afterEmpty,
          t1,
          t2,
          whileHeld,
          freshWhileHeld,
          scanWhileHeld,
          afterT1,
          afterT2,
          orphaned,
          staleBeforeKill,
          afterRestart,
          afterOldRelease,
        };
      }),
    );

    // Empty save didn't disturb complete snapshot
    expect(outcome.afterEmpty.status).toBe("complete");
    expect(outcome.afterEmpty.revision).toBe(outcome.first.revision);
    expect(outcome.afterEmpty.epoch).toBe(outcome.first.epoch);

    // Held tickets block complete and freshness
    expect(outcome.whileHeld.status).toBe("stale");
    expect(outcome.freshWhileHeld.fresh).toBe(false);
    expect(outcome.scanWhileHeld.status).toBe("stale");
    expect(outcome.afterT1.status).toBe("stale");
    expect(outcome.afterT2.status).toBe("complete");
    expect(outcome.afterT2.revision).toBe(outcome.t2.revision);

    // LSP restart incremented epoch and recovered from orphaned ticket without deadlock
    expect(outcome.staleBeforeKill.status).toBe("stale");
    expect(outcome.afterRestart.status).toBe("complete");
    expect(outcome.afterRestart.epoch).toBeGreaterThan(outcome.orphaned.epoch);
    expect(outcome.afterOldRelease.status).toBe("complete");
    expect(outcome.afterOldRelease.epoch).toBe(outcome.afterRestart.epoch);
  });

  test("rejects mutable let, mutable object property, any/unknown, type assertions, i18n escape, and collection traversal while deduplicating confirmed sites", async () => {
    const project = createFixtureProject(tempDir, "provenance-negatives", {
      "src/collections.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { WEAPON_IDS, weapons } from "@project/tables";

export function scanCollections(app: App) {
  const tables = app.get(Tables);
  const all = tables.all(weapons);
  const ids = tables.ids(weapons);
  return { all, ids, count: WEAPON_IDS.length };
}
`,
      "src/assertionsAndMutable.ts": `import type { App } from "@takten/core";
import { defineI18n } from "@takten/i18n";
import { Tables } from "@takten/tables";
import type { MessageKey } from "@project/messages";
import { dialogues_ch2, type DialogueCh2Id, type WeaponId } from "@project/tables";
import { Effect } from "effect";

const Texts = defineI18n({
  source: "en",
  catalog: { "hud.eggs": [[1, "count"], " eggs"] },
  locales: {},
});

function leakI18n(_x: unknown) {}

export function badProvenance(app: App, raw: string, anything: any) {
  const i18n = app.get(Texts);
  leakI18n(i18n);
  let mutableKey = "hud.eggs";
  i18n.message(mutableKey);
  const castKey = raw as MessageKey;
  const castId = raw as WeaponId;

  const mutableObj = { id: "intro-1" as const };
  return { castKey, castId, mutableObj, anything };
}

export const badLoaded = (app: App) =>
  Effect.gen(function* () {
    const tables = app.get(Tables);
    const loaded = yield* tables.load(dialogues_ch2);
    const mutableObj = { id: "intro-1" };
    return loaded.get(mutableObj.id as DialogueCh2Id);
  });
`,
    });

    const snapshot = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences({
          usedMessageGlobs: ["floor.*"],
        });
      }),
    );

    expect(snapshot.status).toBe("unknown-code");
    expect(snapshot.messagesCoverage).toBe("unknown-code");
    expect(snapshot.tablesCoverage["weapons"]?.rows).toBe("unknown-code");
    expect(snapshot.tablesCoverage["dialogues_ch2"]?.rows).toBe("unknown-code");

    // Collection accesses on weapons (`tables.all`, `tables.ids`, `WEAPON_IDS`)
    const collectionReasons = snapshot.unknownReasons.filter(
      (r) => r.scope === "table-rows" && r.table === "weapons" && r.kind === "collection-access",
    );
    expect(collectionReasons.length).toBeGreaterThanOrEqual(3);

    // Explicit type assertions flagged on both MessageKey and WeaponId
    expect(
      snapshot.unknownReasons.some((r) => r.scope === "messages" && r.kind === "type-assertion"),
    ).toBe(true);
    expect(
      snapshot.unknownReasons.some(
        (r) => r.scope === "table-rows" && r.table === "weapons" && r.kind === "type-assertion",
      ),
    ).toBe(true);

    // Whole `i18n` instance escape flagged
    expect(
      snapshot.unknownReasons.some((r) => r.scope === "messages" && r.kind === "method-escape"),
    ).toBe(true);

    // Configured `usedMessageGlobs` emits conservative `possible` sites
    expect(
      snapshot.sites.some(
        (s) =>
          s.target.kind === "message" &&
          s.target.key === "floor.1.title" &&
          s.confidence === "possible",
      ),
    ).toBe(true);
  });

  test("deduplicates overlapping call + contextual literal hits and marks syntax errors unavailable", async () => {
    const project = createFixtureProject(tempDir, "dedupe-and-syntax", {
      "src/main.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons } from "@project/tables";

export const oneHit = (app: App) => app.get(Tables).get(weapons, "pepper-mill");
`,
    });

    const outcome = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const clean = yield* lsp.scanCodeReferences();

        writeFileSync(join(project, "src/main.ts"), `export const broken = (;\n`);
        yield* lsp.notifyFilesChanged([{ file: "src/main.ts", kind: "changed" }]);
        const broken = yield* lsp.scanCodeReferences();
        return { clean, broken };
      }),
    );

    const pepperSites = outcome.clean.sites.filter(
      (s) =>
        s.target.kind === "table-row" &&
        s.target.table === "weapons" &&
        s.target.key === "pepper-mill",
    );
    expect(pepperSites).toHaveLength(1);
    expect(pepperSites[0]?.confidence).toBe("confirmed");
    expect(outcome.broken.status).toBe("unavailable");
    expect(outcome.broken.reason).toContain("Syntax error");
  });

  test("rejects mutable alias escape on as-const containers and rejects numeric '+' concatenation", async () => {
    const project = createFixtureProject(tempDir, "as-const-escape-and-plus", {
      "src/objEscape.ts": `import type { App } from "@takten/core";
import { defineI18n } from "@takten/i18n";

const Texts = defineI18n({
  source: "en",
  catalog: {
    "weapon.fork.name": "Fork",
    "weapon.pepper.name": "Pepper",
  },
  locales: {},
});

export function mutateAliasedObject(app: App) {
  const o = { k: "weapon.fork.name" } as const;
  const alias: { k: string } = o;
  alias.k = "weapon.pepper.name";
  return app.get(Texts).message(o.k);
}
`,
      "src/arrayEscape.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons } from "@project/tables";

export function mutateAliasedArray(app: App) {
  const a = ["fork"] as const;
  const alias: { 0: string } = a as unknown as { 0: string };
  alias[0] = "pepper-mill";
  return app.get(Tables).get(weapons, a[0]);
}
`,
      "src/numericPlus.ts": `import type { App } from "@takten/core";
import { defineI18n } from "@takten/i18n";

const Texts = defineI18n({
  source: "en",
  catalog: {
    "floor.1.title": "F1",
    "floor.2.title": "F2",
    "weapon.fork.name": "Fork",
  },
  locales: {},
});

export function plusCases(app: App) {
  const i18n = app.get(Texts);
  const bad = i18n.message(\`floor.\${1 + 2}.title\`);
  const good = i18n.message("weapon." + "fork" + ".name");
  return bad + good;
}
`,
    });

    const snapshot = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );

    expect(snapshot.messagesCoverage).toBe("unknown-code");
    expect(snapshot.tablesCoverage["weapons"]?.rows).toBe("unknown-code");
    // Must NEVER fabricate `"floor.12.title"` from `1 + 2`!
    expect(
      snapshot.sites.some((s) => s.target.kind === "message" && s.target.key === "floor.12.title"),
    ).toBe(false);
    expect(snapshot.missingMessageKeys.some((m) => m.key === "floor.12.title")).toBe(false);
    // Strict string + string concatenation STILL works as confirmed!
    expect(
      snapshot.sites.some(
        (s) =>
          s.target.kind === "message" &&
          s.target.key === "weapon.fork.name" &&
          s.confidence === "confirmed",
      ),
    ).toBe(true);
  });

  test("handles optional chaining, flags namespace Text.setMessage escape, and downgrades unresolved imports", async () => {
    const project = createFixtureProject(tempDir, "optional-chain-and-namespace", {
      "src/optionalChain.ts": `import type { App } from "@takten/core";
import { defineI18n } from "@takten/i18n";
import { Tables } from "@takten/tables";
import { Text } from "@takten/text";
import { weapons } from "@project/tables";

const Texts = defineI18n({
  source: "en",
  catalog: {
    "weapon.fork.name": "Fork",
    "npc.greet": "Hello",
  },
  locales: {},
});

export function readOptional(app: App, flag: boolean) {
  const i18n = flag ? app.get(Texts) : undefined;
  const text = flag ? app.get(Text) : undefined;
  const tables = flag ? app.get(Tables) : undefined;
  const a = i18n?.message("weapon.fork.name");
  const b = text?.message("npc.greet");
  const c = tables?.byId(weapons)?.fork?.damage;
  return { a, b, c };
}
`,
    });

    const outcome = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const optSnap = yield* lsp.scanCodeReferences();

        // Add namespace property escape `const set = TextNs.setMessage`
        writeFileSync(
          join(project, "src/nsEscape.ts"),
          `import * as TextNs from "@takten/text";
export const escaped = TextNs.setMessage;
`,
        );
        yield* lsp.notifyFilesChanged([{ file: "src/nsEscape.ts", kind: "created" }]);
        const nsSnap = yield* lsp.scanCodeReferences();

        // Add an unresolved module import -> must downgrade to `unavailable` (never `complete / 0`)
        rmSync(join(project, "src/nsEscape.ts"));
        writeFileSync(
          join(project, "src/missingMod.ts"),
          `import { texts } from "./does-not-exist";
export const x = texts.message("weapon.fork.name");
`,
        );
        yield* lsp.notifyFilesChanged([
          { file: "src/nsEscape.ts", kind: "deleted" },
          { file: "src/missingMod.ts", kind: "created" },
        ]);
        const unresolvedSnap = yield* lsp.scanCodeReferences();
        return { optSnap, nsSnap, unresolvedSnap };
      }),
    );

    // Optional chaining detects all 3 confirmed refs cleanly with complete coverage
    expect(outcome.optSnap.status).toBe("complete");
    expect(
      outcome.optSnap.sites.some(
        (s) =>
          s.target.kind === "message" &&
          s.target.key === "weapon.fork.name" &&
          s.confidence === "confirmed",
      ),
    ).toBe(true);
    expect(
      outcome.optSnap.sites.some(
        (s) =>
          s.target.kind === "message" &&
          s.target.key === "npc.greet" &&
          s.confidence === "confirmed",
      ),
    ).toBe(true);
    expect(
      outcome.optSnap.sites.some(
        (s) =>
          s.target.kind === "table-row" &&
          s.target.table === "weapons" &&
          s.target.key === "fork" &&
          s.confidence === "confirmed",
      ),
    ).toBe(true);
    expect(
      outcome.optSnap.sites.some(
        (s) =>
          s.target.kind === "table-column" &&
          s.target.table === "weapons" &&
          s.target.column === "damage" &&
          s.confidence === "confirmed",
      ),
    ).toBe(true);

    // Namespace property escape `TextNs.setMessage` caught as `method-escape`
    expect(outcome.nsSnap.messagesCoverage).toBe("unknown-code");
    expect(
      outcome.nsSnap.unknownReasons.some(
        (r) => r.scope === "messages" && r.kind === "method-escape" && r.file === "src/nsEscape.ts",
      ),
    ).toBe(true);

    // Unresolved module import downgrades to `unavailable`
    expect(outcome.unresolvedSnap.status).toBe("unavailable");
    expect(outcome.unresolvedSnap.reason).toContain("TS2307");
  });

  test("catches .js symlinks, tsconfig.json edits, and escaping dir symlinks in freshness checks", async () => {
    const project = createFixtureProject(tempDir, "symlinks-and-tsconfig", {
      "src/main.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons } from "@project/tables";
export const readFork = (app: App) => app.get(Tables).byId(weapons).fork.damage;
`,
    });
    const tsPath = join(project, "tsconfig.json");
    const tsJson = JSON.parse(readFileSync(tsPath, "utf8")) as {
      compilerOptions: Record<string, unknown>;
    };
    tsJson.compilerOptions["allowJs"] = true;
    writeFileSync(tsPath, JSON.stringify(tsJson, null, 2) + "\n");
    const outsideDir = join(tempDir, "outside-symlink-target");
    mkdirSync(outsideDir, { recursive: true });
    const outsideJs = join(outsideDir, "dynamic.js");
    writeFileSync(outsideJs, `export const sneaky = 1;\n`);

    const outcome = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const initial = yield* lsp.scanCodeReferences();
        const freshInitial = yield* lsp.verifyCodeReferencesFresh();

        // 1. Add a `.js` symlink after scan -> freshness check must catch it!
        const jsLink = join(project, "src/linked.js");
        symlinkSync(outsideJs, jsLink);
        const afterJsSymlink = yield* lsp.verifyCodeReferencesFresh();
        // Rescanning while the `.js` symlink exists must mark coverage `unknown-code`
        const snapWithJsSymlink = yield* lsp.scanCodeReferences();
        rmSync(jsLink);

        // 2. Rescan clean, then edit `tsconfig.json` -> freshness check must catch it!
        yield* lsp.scanCodeReferences();
        const tsconfigPath = join(project, "tsconfig.json");
        const origTsconfig = readFileSync(tsconfigPath, "utf8");
        writeFileSync(tsconfigPath, origTsconfig.replace('"ES2023"', '"ES2022"'));
        const afterTsconfigEdit = yield* lsp.verifyCodeReferencesFresh();
        writeFileSync(tsconfigPath, origTsconfig);

        // 3. Rescan clean, then add a directory symlink escaping projectRoot -> unreadablePaths!
        yield* lsp.scanCodeReferences();
        const dirLink = join(project, "src/escaped-dir");
        symlinkSync(outsideDir, dirLink);
        const afterDirSymlink = yield* lsp.verifyCodeReferencesFresh();
        rmSync(dirLink);

        return {
          initial,
          freshInitial,
          afterJsSymlink,
          snapWithJsSymlink,
          afterTsconfigEdit,
          afterDirSymlink,
        };
      }),
    );

    expect(outcome.initial.status).toBe("complete");
    expect(outcome.initial.fileHashes["tsconfig.json"]).toBeDefined();
    expect(outcome.freshInitial.fresh).toBe(true);

    expect(outcome.afterJsSymlink.fresh).toBe(false);
    if (!outcome.afterJsSymlink.fresh) {
      expect(outcome.afterJsSymlink.addedFiles).toContain("src/linked.js");
    }
    expect(outcome.snapWithJsSymlink.status).toBe("unknown-code");
    expect(
      outcome.snapWithJsSymlink.unknownReasons.some(
        (r) => r.kind === "js-file" && r.file === "src/linked.js",
      ),
    ).toBe(true);

    expect(outcome.afterTsconfigEdit.fresh).toBe(false);
    if (!outcome.afterTsconfigEdit.fresh) {
      expect(outcome.afterTsconfigEdit.changedFiles).toContain("tsconfig.json");
    }

    expect(outcome.afterDirSymlink.fresh).toBe(false);
    if (!outcome.afterDirSymlink.fresh) {
      expect(outcome.afterDirSymlink.unreadablePaths).toContain("src/escaped-dir");
    }
  });

  test("context updates bump revision, invalidate old snapshots, and prevent stale scan races; missing decoded table metadata downgrades", async () => {
    const project = createFixtureProject(tempDir, "context-revision-and-csv", {
      "src/main.ts": `export const ok = 1;\n`,
      // CSV with quoted comma where ad-hoc `split(",")` would misparse if it still existed
      "tables/quoted.csv": `desc,id\n"hello, world",row-1\n`,
    });

    const outcome = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const snap1 = yield* lsp.scanCodeReferences({});
        const snap2 = yield* lsp.scanCodeReferences({
          usedMessageGlobs: ["floor.*"],
        });
        const oldFresh = yield* lsp.verifyCodeReferencesFresh(snap1);
        const newFresh = yield* lsp.verifyCodeReferencesFresh(snap2);

        // Concurrent ticket opened during a manual scan must prevent stale result publication/return
        const raceScope = yield* Scope.make();
        const raceFiber = yield* Effect.forkChild(lsp.scanCodeReferences({}));
        yield* lsp.acquireSyncBatch().pipe(Scope.provide(raceScope));
        const raceResult = yield* Fiber.join(raceFiber);
        yield* Scope.close(raceScope, Exit.void);

        // `usedTableRowGlobs` for `quoted` (which has NO `.takten/tables.ts` and NO decoded `context.tables`)
        // must downgrade `quoted.rows` to `unknown-code` instead of guessing CSV via `split(",")`!
        const missingMetaSnap = yield* lsp.scanCodeReferences({
          usedTableRowGlobs: { quoted: ["row-*"] },
        });

        return { snap1, snap2, oldFresh, newFresh, raceResult, missingMetaSnap };
      }),
    );

    expect(outcome.snap2.revision).toBeGreaterThan(outcome.snap1.revision);
    expect(outcome.oldFresh.fresh).toBe(false);
    if (!outcome.oldFresh.fresh) {
      expect(outcome.oldFresh.status).toBe("stale");
    }
    expect(outcome.newFresh.fresh).toBe(true);
    expect(
      outcome.snap2.sites.some(
        (s) => s.target.kind === "message" && s.target.key === "floor.1.title",
      ),
    ).toBe(true);

    // Even if `raceFiber` finished scanning after the ticket opened, it must NEVER return `complete`
    expect(outcome.raceResult.status).toBe("stale");

    // Missing decoded metadata for `quoted` explicitly downgrades to `unknown-code`
    expect(outcome.missingMetaSnap.tablesCoverage["quoted"]?.rows).toBe("unknown-code");
    expect(
      outcome.missingMetaSnap.sites.some(
        (s) => s.target.kind === "table-row" && s.target.table === "quoted",
      ),
    ).toBe(false);
  });

  test("catches cross-file `export { keys }` mutable alias escape and spread-array element indexing", async () => {
    const project = createFixtureProject(tempDir, "cross-file-export-and-spread", {
      "src/defs.ts": `const keys = { k: "weapon.fork.name" } as const;
export { keys };
`,
      "src/mutator.ts": `import { keys } from "./defs";

export function mutateAcrossFiles() {
  const alias: { k: string } = keys;
  alias.k = "weapon.pepper.name";
}
`,
      "src/reader.ts": `import type { App } from "@takten/core";
import { defineI18n } from "@takten/i18n";
import { Tables } from "@takten/tables";
import { weapons } from "@project/tables";
import { keys } from "./defs";

const Texts = defineI18n({
  source: "en",
  catalog: {
    "weapon.fork.name": "Fork",
    "weapon.pepper.name": "Pepper",
  },
  locales: {},
});

export function readCrossFile(app: App) {
  const msg = app.get(Texts).message(keys.k);
  // Index 1 of [...["fork", "pepper-mill"], "fork"] is "pepper-mill", NOT AST element[1] ("fork")!
  const spreadRow = app.get(Tables).get(weapons, ([...["fork", "pepper-mill"], "fork"] as const)[1]);
  return { msg, spreadRow };
}
`,
    });

    const snapshot = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );

    // Cross-file `export { keys }` mutated via `alias: { k: string } = keys` MUST NOT be `complete`!
    expect(snapshot.messagesCoverage).toBe("unknown-code");

    // Spread array indexing expands all proven elements ("fork" AND "pepper-mill") as `possible`,
    // never falsely claiming only AST element[1] as `confirmed` while missing `"pepper-mill"`!
    expect(snapshot.tablesCoverage["weapons"]?.rows).toBe("complete");
    expect(
      snapshot.sites.some(
        (s) =>
          s.target.kind === "table-row" &&
          s.target.table === "weapons" &&
          s.target.key === "pepper-mill" &&
          s.confidence === "possible",
      ),
    ).toBe(true);
    expect(
      snapshot.sites.some(
        (s) =>
          s.target.kind === "table-row" &&
          s.target.table === "weapons" &&
          s.target.key === "fork" &&
          s.confidence === "possible",
      ),
    ).toBe(true);
  });

  test("tracks Pick<I18n, 'message'> projected bindings and downgrades structural projection escapes", async () => {
    const project = createFixtureProject(tempDir, "projected-service-bindings", {
      "src/pickProjected.ts": `import type { App } from "@takten/core";
import { defineI18n, type I18n } from "@takten/i18n";

const Texts = defineI18n({
  source: "en",
  catalog: {
    "weapon.fork.name": "Fork",
    "weapon.pepper.name": "Pepper",
  },
  locales: {},
});

export function usePick(app: App) {
  const i18n: Pick<I18n, "message"> = app.get(Texts);
  return i18n.message("weapon.pepper.name");
}
`,
    });

    const outcome = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const pickSnap = yield* lsp.scanCodeReferences();

        // Also verify structural interface projection `{ message(k: string): string }` cannot slip through
        writeFileSync(
          join(project, "src/structuralProjected.ts"),
          `import type { App } from "@takten/core";
import { defineI18n } from "@takten/i18n";

const Texts = defineI18n({
  source: "en",
  catalog: { "weapon.fork.name": "Fork" },
  locales: {},
});

export function useStructural(app: App) {
  const hidden: { message(key: string): string } = app.get(Texts);
  return hidden.message("weapon.fork.name");
}
`,
        );
        yield* lsp.notifyFilesChanged([{ file: "src/structuralProjected.ts", kind: "created" }]);
        const structuralSnap = yield* lsp.scanCodeReferences();
        return { pickSnap, structuralSnap };
      }),
    );

    // `Pick<I18n, "message">` is recognized: captures confirmed `"weapon.pepper.name"` (never `complete/0`)!
    expect(outcome.pickSnap.messagesCoverage).toBe("complete");
    expect(
      outcome.pickSnap.sites.some(
        (s) =>
          s.target.kind === "message" &&
          s.target.key === "weapon.pepper.name" &&
          s.confidence === "confirmed",
      ),
    ).toBe(true);

    // Structural projection hides the service type -> explicitly flagged as `method-escape` (`unknown-code`)!
    expect(outcome.structuralSnap.messagesCoverage).toBe("unknown-code");
    expect(
      outcome.structuralSnap.unknownReasons.some(
        (r) =>
          r.scope === "messages" &&
          r.kind === "method-escape" &&
          r.file === "src/structuralProjected.ts",
      ),
    ).toBe(true);
  });

  test("external tsconfig.json paths edit keeps manual scan stale until LSP syncs or restarts", async () => {
    const project = createFixtureProject(tempDir, "tsconfig-paths-sync", {
      "src/targetA.ts": `export const KEY = "weapon.fork.name" as const;\n`,
      "src/targetB.ts": `export const KEY = "weapon.pepper.name" as const;\n`,
      "src/main.ts": `import type { App } from "@takten/core";
import { defineI18n } from "@takten/i18n";
import { KEY } from "@custom/target";

const Texts = defineI18n({
  source: "en",
  catalog: {
    "weapon.fork.name": "Fork",
    "weapon.pepper.name": "Pepper",
  },
  locales: {},
});

export const label = (app: App) => app.get(Texts).message(KEY);
`,
    });

    // Add initial `@custom/target` -> `./src/targetA.ts` mapping to tsconfig.json
    const tsconfigPath = join(project, "tsconfig.json");
    const parsedTsconfig = JSON.parse(readFileSync(tsconfigPath, "utf8")) as {
      compilerOptions: { paths: Record<string, string[]> };
    };
    parsedTsconfig.compilerOptions.paths["@custom/target"] = ["./src/targetA.ts"];
    writeFileSync(tsconfigPath, JSON.stringify(parsedTsconfig, null, 2) + "\n");

    const outcome = await runWithLsp(
      { projectRoot: project, enableReferenceScanning: true, referenceScanDebounceMs: 25 },
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const initial = yield* lsp.scanCodeReferences();
        const freshInitial = yield* lsp.verifyCodeReferencesFresh();

        // Externally modify `tsconfig.json` `paths` to point to `targetB.ts` WITHOUT notifying LSP
        parsedTsconfig.compilerOptions.paths["@custom/target"] = ["./src/targetB.ts"];
        writeFileSync(tsconfigPath, JSON.stringify(parsedTsconfig, null, 2) + "\n");

        const freshAfterEdit = yield* lsp.verifyCodeReferencesFresh();
        // Manual scan without syncing config to LSP MUST stay `stale` (must NOT stamp new tsconfig hash!)
        const unsyncedScan = yield* lsp.scanCodeReferences();
        const freshAfterUnsyncedScan = yield* lsp.verifyCodeReferencesFresh();

        // Now notify LSP of the tsconfig change (syncing baseline) and rescan
        yield* lsp.notifyFilesChanged([{ file: "tsconfig.json", kind: "changed" }]);
        const syncedScan = yield* lsp.scanCodeReferences();
        const freshAfterSync = yield* lsp.verifyCodeReferencesFresh();

        return {
          initial,
          freshInitial,
          freshAfterEdit,
          unsyncedScan,
          freshAfterUnsyncedScan,
          syncedScan,
          freshAfterSync,
        };
      }),
    );

    expect(outcome.initial.status).toBe("complete");
    expect(outcome.freshInitial.fresh).toBe(true);
    expect(
      outcome.initial.sites.some(
        (s) => s.target.kind === "message" && s.target.key === "weapon.fork.name",
      ),
    ).toBe(true);

    // Unsynced external `tsconfig.json` edit must block both freshness AND manual scan
    expect(outcome.freshAfterEdit.fresh).toBe(false);
    expect(outcome.unsyncedScan.status).toBe("stale");
    expect(outcome.freshAfterUnsyncedScan.fresh).toBe(false);

    // Once notified/synced, scan completes and sees the updated targetB mapping cleanly
    expect(outcome.syncedScan.status).toBe("complete");
    expect(outcome.freshAfterSync.fresh).toBe(true);
    expect(
      outcome.syncedScan.sites.some(
        (s) => s.target.kind === "message" && s.target.key === "weapon.pepper.name",
      ),
    ).toBe(true);
  });

  test("catches dynamic import() mutation of exported as-const containers and TextApi parameter escapes", async () => {
    const project = createFixtureProject(tempDir, "dynamic-import-and-text-escape", {
      "src/main.ts": `import type { App } from "@takten/core";
import { defineI18n } from "@takten/i18n";

const Texts = defineI18n({
  source: "en",
  catalog: {
    "weapon.fork.name": "Fork",
    "weapon.pepper.name": "Pepper",
  },
  locales: {},
});

const keys = { k: "weapon.fork.name" } as const;
export { keys };

export const read = (app: App) => app.get(Texts).message(keys.k);
`,
      "src/dynamicMutator.ts": `export async function mutateViaDynamicImport() {
  const mod = await import("./main");
  const writable: { k: string } = mod.keys;
  writable.k = "weapon.pepper.name";
}
`,
    });

    const outcome = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const dynSnap = yield* lsp.scanCodeReferences();

        // Replace project with a `render(app.get(Text))` parameter escape
        rmSync(join(project, "src/dynamicMutator.ts"));
        writeFileSync(
          join(project, "src/main.ts"),
          `import type { App } from "@takten/core";
import { Text } from "@takten/text";

function render(t: { message(key: string): string }) {
  return t.message("weapon.pepper.name");
}

export const draw = (app: App) => render(app.get(Text));
`,
        );
        yield* lsp.notifyFilesChanged([
          { file: "src/dynamicMutator.ts", kind: "deleted" },
          { file: "src/main.ts", kind: "changed" },
        ]);
        const textEscapeSnap = yield* lsp.scanCodeReferences();
        return { dynSnap, textEscapeSnap };
      }),
    );

    // Exported `as const` container mutated via `await import("./main")` MUST downgrade to `unknown-code`!
    expect(outcome.dynSnap.messagesCoverage).toBe("unknown-code");

    // Passing `app.get(Text)` into `render(t)` MUST downgrade to `unknown-code` (`method-escape`)!
    expect(outcome.textEscapeSnap.messagesCoverage).toBe("unknown-code");
    expect(
      outcome.textEscapeSnap.unknownReasons.some(
        (r) => r.scope === "messages" && r.kind === "method-escape" && r.file === "src/main.ts",
      ),
    ).toBe(true);
  });

  test("tracks recursive tsconfig extends closure (including JSONC and extensionless paths) in freshness and sync baseline", async () => {
    const project = createFixtureProject(tempDir, "tsconfig-extends-closure", {
      "src/targetA.ts": `export const KEY = "weapon.fork.name" as const;\n`,
      "src/targetB.ts": `export const KEY = "weapon.pepper.name" as const;\n`,
      "src/main.ts": `import type { App } from "@takten/core";
import { defineI18n } from "@takten/i18n";
import { KEY } from "@custom/ext";

const Texts = defineI18n({
  source: "en",
  catalog: {
    "weapon.fork.name": "Fork",
    "weapon.pepper.name": "Pepper",
  },
  locales: {},
});

export const label = (app: App) => app.get(Texts).message(KEY);
`,
    });

    const tsconfigPath = join(project, "tsconfig.json");
    const parsedTsconfig = JSON.parse(readFileSync(tsconfigPath, "utf8")) as {
      compilerOptions: Record<string, unknown> & { paths: Record<string, string[]> };
      include: string[];
    };
    const baseConfigPath = join(project, "project-base.json");
    const writeBase = (targetFile: string) => {
      const pathsWithCustom = {
        ...parsedTsconfig.compilerOptions.paths,
        "@custom/ext": [targetFile],
      };
      // Include JSONC comments & trailing comma to verify JSONC parsing
      writeFileSync(
        baseConfigPath,
        `// Shared base tsconfig\n{\n  "compilerOptions": {\n    "paths": ${JSON.stringify(pathsWithCustom, null, 2)},\n  },\n}\n`,
      );
    };
    writeBase("./src/targetA.ts");

    const { paths: _omitted, ...restOptions } = parsedTsconfig.compilerOptions;
    // Reference base config WITHOUT `.json` extension
    writeFileSync(
      tsconfigPath,
      JSON.stringify(
        {
          extends: "./project-base",
          compilerOptions: restOptions,
          include: parsedTsconfig.include,
        },
        null,
        2,
      ) + "\n",
    );

    const outcome = await runWithLsp(
      { projectRoot: project, enableReferenceScanning: true, referenceScanDebounceMs: 25 },
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const initial = yield* lsp.scanCodeReferences();
        const freshInitial = yield* lsp.verifyCodeReferencesFresh();

        // Modify `project-base.json` `paths` externally WITHOUT notifying LSP
        writeBase("./src/targetB.ts");
        const freshAfterEdit = yield* lsp.verifyCodeReferencesFresh();
        const unsyncedScan = yield* lsp.scanCodeReferences();
        const freshAfterUnsynced = yield* lsp.verifyCodeReferencesFresh();

        // Notify LSP of `project-base.json` change and rescan
        yield* lsp.notifyFilesChanged([{ file: "project-base.json", kind: "changed" }]);
        const syncedScan = yield* lsp.scanCodeReferences();
        const freshAfterSync = yield* lsp.verifyCodeReferencesFresh();

        return {
          initial,
          freshInitial,
          freshAfterEdit,
          unsyncedScan,
          freshAfterUnsynced,
          syncedScan,
          freshAfterSync,
        };
      }),
    );

    expect(outcome.initial.status).toBe("complete");
    expect(outcome.initial.fileHashes["project-base.json"]).toBeDefined();
    expect(outcome.freshInitial.fresh).toBe(true);
    expect(
      outcome.initial.sites.some(
        (s) => s.target.kind === "message" && s.target.key === "weapon.fork.name",
      ),
    ).toBe(true);

    // Unsynced edit to extended `project-base.json` must fail freshness AND keep manual scan stale
    expect(outcome.freshAfterEdit.fresh).toBe(false);
    if (!outcome.freshAfterEdit.fresh) {
      expect(outcome.freshAfterEdit.changedFiles).toContain("project-base.json");
    }
    expect(outcome.unsyncedScan.status).toBe("stale");
    expect(outcome.freshAfterUnsynced.fresh).toBe(false);

    // After syncing `project-base.json`, scan completes and sees targetB
    expect(outcome.syncedScan.status).toBe("complete");
    expect(outcome.freshAfterSync.fresh).toBe(true);
    expect(
      outcome.syncedScan.sites.some(
        (s) => s.target.kind === "message" && s.target.key === "weapon.pepper.name",
      ),
    ).toBe(true);
  });

  test("tracks plain relative tsconfig references[] custom filenames and flags missing references", async () => {
    const project = createFixtureProject(tempDir, "tsconfig-references-relative", {
      "src/main.ts": `export const rootVal = 1;\n`,
      "child/helper.ts": `export const childVal = 2;\n`,
      "child/other.ts": `export const otherVal = 3;\n`,
      "child/settings.json":
        JSON.stringify(
          {
            compilerOptions: {
              composite: true,
              target: "ES2023",
              module: "ESNext",
              moduleResolution: "Bundler",
              strict: true,
              noEmit: true,
              skipLibCheck: true,
            },
            include: ["./helper.ts"],
          },
          null,
          2,
        ) + "\n",
      "child/win-ref.json":
        JSON.stringify(
          {
            compilerOptions: {
              composite: true,
              target: "ES2023",
              module: "ESNext",
              moduleResolution: "Bundler",
              strict: true,
              noEmit: true,
              skipLibCheck: true,
            },
            include: ["./other.ts"],
          },
          null,
          2,
        ) + "\n",
    });

    const tsconfigPath = join(project, "tsconfig.json");
    const parsedTsconfig = JSON.parse(readFileSync(tsconfigPath, "utf8")) as {
      compilerOptions: Record<string, unknown>;
      include: string[];
      references?: { path: string }[];
    };
    // Cover both forward-slash and backslash plain relative paths without leading `./`
    parsedTsconfig.references = [{ path: "child/settings.json" }, { path: "child\\win-ref.json" }];
    writeFileSync(tsconfigPath, JSON.stringify(parsedTsconfig, null, 2) + "\n");

    const outcome = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const initial = yield* lsp.scanCodeReferences();
        const freshInitial = yield* lsp.verifyCodeReferencesFresh();

        // 1. Modify custom-named child config `child/settings.json` -> freshness & manual scan must catch it!
        const childCfgPath = join(project, "child/settings.json");
        const origChild = readFileSync(childCfgPath, "utf8");
        writeFileSync(childCfgPath, origChild.replace('"ES2023"', '"ES2022"'));
        const freshAfterChildEdit = yield* lsp.verifyCodeReferencesFresh();
        const unsyncedChildScan = yield* lsp.scanCodeReferences();

        // 2. Restore clean snapshot, then delete `child/settings.json` so reference target is missing -> unreadablePaths forces stale!
        writeFileSync(childCfgPath, origChild);
        yield* lsp.scanCodeReferences();
        rmSync(childCfgPath);
        const freshAfterChildMissing = yield* lsp.verifyCodeReferencesFresh();

        return {
          initial,
          freshInitial,
          freshAfterChildEdit,
          unsyncedChildScan,
          freshAfterChildMissing,
        };
      }),
    );

    expect(outcome.initial.status).toBe("complete");
    expect(outcome.initial.fileHashes["child/settings.json"]).toBeDefined();
    expect(outcome.initial.fileHashes["child/win-ref.json"]).toBeDefined();
    expect(outcome.freshInitial.fresh).toBe(true);

    expect(outcome.freshAfterChildEdit.fresh).toBe(false);
    if (!outcome.freshAfterChildEdit.fresh) {
      expect(outcome.freshAfterChildEdit.changedFiles).toContain("child/settings.json");
    }
    expect(outcome.unsyncedChildScan.status).toBe("stale");

    expect(outcome.freshAfterChildMissing.fresh).toBe(false);
    if (!outcome.freshAfterChildMissing.fresh) {
      expect(outcome.freshAfterChildMissing.unreadablePaths).toContain(
        "tsconfig.json->child/settings.json",
      );
    }
  });

  test("tracks backslash absolute-path tsconfig extends in freshness and sync baseline", async () => {
    const project = createFixtureProject(tempDir, "tsconfig-extends-backslash-abs", {
      "src/targetA.ts": `export const KEY = "weapon.fork.name" as const;\n`,
      "src/targetB.ts": `export const KEY = "weapon.pepper.name" as const;\n`,
      "src/main.ts": `import type { App } from "@takten/core";
import { defineI18n } from "@takten/i18n";
import { KEY } from "@custom/winabs";

const Texts = defineI18n({
  source: "en",
  catalog: {
    "weapon.fork.name": "Fork",
    "weapon.pepper.name": "Pepper",
  },
  locales: {},
});

export const label = (app: App) => app.get(Texts).message(KEY);
`,
    });

    const tsconfigPath = join(project, "tsconfig.json");
    const parsedTsconfig = JSON.parse(readFileSync(tsconfigPath, "utf8")) as {
      compilerOptions: Record<string, unknown> & { paths: Record<string, string[]> };
      include: string[];
    };
    const absBasePath = join(project, "win-abs-base.json");
    const writeAbsBase = (targetFile: string) => {
      writeFileSync(
        absBasePath,
        JSON.stringify(
          {
            compilerOptions: {
              paths: {
                ...parsedTsconfig.compilerOptions.paths,
                "@custom/winabs": [targetFile],
              },
            },
          },
          null,
          2,
        ) + "\n",
      );
    };
    writeAbsBase("./src/targetA.ts");

    const { paths: _omitted, ...restOptions } = parsedTsconfig.compilerOptions;
    // Write canonical absolute path with backslashes (e.g. `\private\tmp\...\win-abs-base.json`)
    const backslashAbsExtends = realpathSync(absBasePath).replaceAll("/", "\\");
    writeFileSync(
      tsconfigPath,
      JSON.stringify(
        {
          extends: backslashAbsExtends,
          compilerOptions: restOptions,
          include: parsedTsconfig.include,
        },
        null,
        2,
      ) + "\n",
    );

    const outcome = await runWithLsp(
      { projectRoot: project, enableReferenceScanning: true, referenceScanDebounceMs: 25 },
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const initial = yield* lsp.scanCodeReferences();
        const freshInitial = yield* lsp.verifyCodeReferencesFresh();

        // Externally modify backslash-extended base config without notifying LSP
        writeAbsBase("./src/targetB.ts");
        const freshAfterEdit = yield* lsp.verifyCodeReferencesFresh();
        const unsyncedScan = yield* lsp.scanCodeReferences();

        // Notify LSP of the edit and rescan
        yield* lsp.notifyFilesChanged([{ file: "win-abs-base.json", kind: "changed" }]);
        const syncedScan = yield* lsp.scanCodeReferences();
        const freshAfterSync = yield* lsp.verifyCodeReferencesFresh();

        return {
          initial,
          freshInitial,
          freshAfterEdit,
          unsyncedScan,
          syncedScan,
          freshAfterSync,
        };
      }),
    );

    expect(outcome.initial.status).toBe("complete");
    expect(outcome.initial.fileHashes["win-abs-base.json"]).toBeDefined();
    expect(outcome.freshInitial.fresh).toBe(true);
    expect(
      outcome.initial.sites.some(
        (s) => s.target.kind === "message" && s.target.key === "weapon.fork.name",
      ),
    ).toBe(true);

    expect(outcome.freshAfterEdit.fresh).toBe(false);
    if (!outcome.freshAfterEdit.fresh) {
      expect(outcome.freshAfterEdit.changedFiles).toContain("win-abs-base.json");
    }
    expect(outcome.unsyncedScan.status).toBe("stale");

    expect(outcome.syncedScan.status).toBe("complete");
    expect(outcome.freshAfterSync.fresh).toBe(true);
    expect(
      outcome.syncedScan.sites.some(
        (s) => s.target.kind === "message" && s.target.key === "weapon.pepper.name",
      ),
    ).toBe(true);
  });

  test("handles malformed non-array tsconfig references without crashing and selects distinct glob/exclude anchors in shared src/", async () => {
    // 1. Malformed `"references": {}` must not throw unhandled TypeError during startup anchor discovery
    const badRefProject = createFixtureProject(tempDir, "malformed-references-obj", {
      "src/main.ts": `export const ok = 1;\n`,
    });
    const badTsconfigPath = join(badRefProject, "tsconfig.json");
    const badParsed = JSON.parse(readFileSync(badTsconfigPath, "utf8")) as Record<string, unknown>;
    badParsed.references = {};
    writeFileSync(badTsconfigPath, JSON.stringify(badParsed, null, 2) + "\n");

    const badOutcome = await runWithLsp(
      badRefProject,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );
    // Server starts and scans instead of crashing with unhandled TypeError
    expect(["complete", "unavailable", "unknown-code"]).toContain(badOutcome.status);

    // 2. Two sibling sub-configs sharing `src/` via glob `src/a*.ts` (with `exclude`) and `src/b*.ts`
    const globProject = createFixtureProject(tempDir, "shared-src-glob-anchors", {
      "src/a-excluded.ts": `export const excluded = 0;\n`,
      "src/a-real.ts": `export const aVal = 1;\n`,
      "src/b-real.ts": `export const bVal = 2;\n`,
      "tsconfig.a.json":
        JSON.stringify(
          {
            compilerOptions: {
              composite: true,
              target: "ES2023",
              module: "ESNext",
              moduleResolution: "Bundler",
              strict: true,
              noEmit: true,
              skipLibCheck: true,
            },
            include: ["src/a*.ts"],
            exclude: ["src/a-excluded.ts"],
          },
          null,
          2,
        ) + "\n",
      "tsconfig.b.json":
        JSON.stringify(
          {
            compilerOptions: {
              composite: true,
              target: "ES2023",
              module: "ESNext",
              moduleResolution: "Bundler",
              strict: true,
              noEmit: true,
              skipLibCheck: true,
            },
            include: ["src/b*.ts"],
          },
          null,
          2,
        ) + "\n",
    });
    const globRootTsconfig = join(globProject, "tsconfig.json");
    const globParsed = JSON.parse(readFileSync(globRootTsconfig, "utf8")) as Record<
      string,
      unknown
    >;
    globParsed.include = ["src/a-excluded.ts"];
    globParsed.references = [{ path: "./tsconfig.a.json" }, { path: "./tsconfig.b.json" }];
    writeFileSync(globRootTsconfig, JSON.stringify(globParsed, null, 2) + "\n");

    const globOutcome = await runWithLsp(
      globProject,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );
    expect(globOutcome.status).toBe("complete");
    expect(globOutcome.fileHashes["src/a-real.ts"]).toBeDefined();
    expect(globOutcome.fileHashes["src/b-real.ts"]).toBeDefined();
  });

  test("discoverProjectAnchors follows extends-inherited include/exclude and default recursive **/* at startup", async () => {
    const project = createFixtureProject(
      tempDir,
      "extends-inherited-and-default-recursive-anchors",
      {
        "src/a-only.ts": `export const aOnly = 1;\n`,
        "src/b-excluded.ts": `export const bExcluded = 0;\n`,
        "src/b-real.ts": `import type { App } from "@takten/core";
import { defineI18n } from "@takten/i18n";

const TextsB = defineI18n({
  source: "en",
  catalog: { "weapon.pepper.name": "Pepper" },
  locales: {},
});

export const readB = (app: App) => app.get(TextsB).message("weapon.pepper.name");
`,
        "src/deep/c-real.ts": `import type { App } from "@takten/core";
import { defineI18n } from "@takten/i18n";

const TextsC = defineI18n({
  source: "en",
  catalog: { "weapon.fork.name": "Fork" },
  locales: {},
});

export const readC = (app: App) => app.get(TextsC).message("weapon.fork.name");
`,
      },
    );

    const rootTsconfigPath = join(project, "tsconfig.json");
    const baseParsed = JSON.parse(readFileSync(rootTsconfigPath, "utf8")) as {
      compilerOptions: Record<string, unknown>;
    };
    const sharedCompilerOptions = {
      ...baseParsed.compilerOptions,
      composite: true,
    };

    // Base configs under `configs/` do NOT match root `tsconfig*.json`, so `discoverProjectAnchors`
    // can only find `src/b-real.ts` by walking `extends` and `src/deep/c-real.ts` via default `**/*`.
    mkdirSync(join(project, "configs"), { recursive: true });
    writeFileSync(
      join(project, "configs/b-base.json"),
      JSON.stringify(
        {
          compilerOptions: sharedCompilerOptions,
          include: ["../src/b*.ts"],
          exclude: ["../src/b-excluded.ts"],
        },
        null,
        2,
      ) + "\n",
    );
    writeFileSync(
      join(project, "configs/c-base.json"),
      JSON.stringify(
        {
          compilerOptions: sharedCompilerOptions,
          exclude: ["../src/a*.ts", "../src/b*.ts"],
        },
        null,
        2,
      ) + "\n",
    );
    writeFileSync(
      join(project, "tsconfig.a.json"),
      JSON.stringify(
        {
          compilerOptions: sharedCompilerOptions,
          // Keep `src/b-excluded.ts` owned by `tsconfig.a.json` while `tsconfig.b.json` and `tsconfig.c.json`
          // exclude it, so `discoverProjectAnchors` still proves it picks `src/b-real.ts` and `src/deep/c-real.ts`
          // without relying on inferred-project loading for orphaned files.
          include: ["src/a*.ts", "src/b-excluded.ts"],
        },
        null,
        2,
      ) + "\n",
    );
    writeFileSync(
      join(project, "tsconfig.b.json"),
      JSON.stringify({ extends: "./configs/b-base.json" }, null, 2) + "\n",
    );
    writeFileSync(
      join(project, "tsconfig.c.json"),
      JSON.stringify({ extends: "./configs/c-base.json" }, null, 2) + "\n",
    );
    writeFileSync(
      rootTsconfigPath,
      JSON.stringify(
        {
          files: [],
          references: [
            { path: "./tsconfig.a.json" },
            { path: "./tsconfig.b.json" },
            { path: "./tsconfig.c.json" },
          ],
        },
        null,
        2,
      ) + "\n",
    );

    // Strict isolated disk snapshots bypass `discoverProjectAnchors()` via `discoverDiskSnapshotTsconfigs`,
    // so run in non-mapper mode to ensure `discoverProjectAnchors()` actually loads `tsconfig.b.json`
    // (`src/b-real.ts`) and `tsconfig.c.json` (`src/deep/c-real.ts`) at startup.
    const outcome = await runWithLsp(
      { projectRoot: project, enableContentMapper: false },
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const snapshot = yield* lsp.scanCodeReferences();
        const symbolsB = yield* lsp.workspaceSymbols("readB");
        const symbolsC = yield* lsp.workspaceSymbols("readC");
        return { snapshot, symbolsB, symbolsC };
      }),
    );

    expect(outcome.snapshot.status).toBe("complete");
    expect(
      outcome.snapshot.sites.some(
        (s) =>
          s.location.file === "src/b-real.ts" &&
          s.target.kind === "message" &&
          s.target.key === "weapon.pepper.name",
      ),
    ).toBe(true);
    expect(
      outcome.snapshot.sites.some(
        (s) =>
          s.location.file === "src/deep/c-real.ts" &&
          s.target.kind === "message" &&
          s.target.key === "weapon.fork.name",
      ),
    ).toBe(true);
    expect(outcome.symbolsB.some((s) => s.name === "readB" && s.file === "src/b-real.ts")).toBe(
      true,
    );
    expect(
      outcome.symbolsC.some((s) => s.name === "readC" && s.file === "src/deep/c-real.ts"),
    ).toBe(true);
  });

  test("reads i18n.dir and targetOverlays accurately from JSONC takten.json with comments and trailing commas", async () => {
    const project = createFixtureProject(tempDir, "jsonc-engine-hints", {
      "strings/zh-CN.messages": JSON.stringify({ "custom.greeting": "你好" }) + "\n",
      "overlays/wechat.zh-CN.messages": JSON.stringify({ "custom.greeting": "你好微信" }) + "\n",
      "src/app.ts": "export const ready = true;\n",
    });

    writeFileSync(
      join(project, "takten.json"),
      [
        "\uFEFF// Project config with JSONC comments",
        "{",
        '  "name": "jsonc-engine-hints",',
        "  /* Keep custom i18n dir and target overlay */",
        '  "remoteUrl": "https://cdn.example.com/*ok*//",',
        '  "i18n": {',
        '    "dir": "strings", // non-default locale dir',
        '    "source": "zh-CN",',
        '    "locales": ["en",],',
        '    "targetOverlays": {',
        '      "wechat": {',
        '        "zh-CN": "overlays/wechat.zh-CN.messages",',
        "      },",
        "    },",
        "  },",
        "}",
      ].join("\n"),
    );

    const outcome = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences({
          usedMessageGlobs: ["custom.*"],
        });
      }),
    );

    expect(outcome.status).toBe("complete");
    expect(outcome.fileHashes["takten.json"]).toBeDefined();
    expect(outcome.fileHashes["strings/zh-CN.messages"]).toBeDefined();
    expect(outcome.fileHashes["overlays/wechat.zh-CN.messages"]).toBeDefined();
    expect(
      outcome.sites.some(
        (s) =>
          s.location.file === "takten.json" &&
          s.target.kind === "message" &&
          s.target.key === "custom.greeting",
      ),
    ).toBe(true);
  });

  test("isolates disk reference scans from live didChange overlays while surfacing uncommitted TS references via ensureLiveOverlayReferences", async () => {
    const project = createFixtureProject(tempDir, "isolated-live-overlay", {
      "src/main.ts": [
        `import type { App } from "@takten/core";`,
        `import { defineI18n } from "@takten/i18n";`,
        `import type { MessageParamsMap } from "@project/messages";`,
        ``,
        `const Texts = defineI18n<MessageParamsMap>()({`,
        `  source: "zh-CN",`,
        `  catalog: { "floor.1.title": "第一层", "floor.2.title": "第二层" },`,
        `  locales: {},`,
        `});`,
        ``,
        `export const showDiskTitle = (app: App) => app.get(Texts).t("floor.1.title");`,
        ``,
      ].join("\n"),
    });

    const outcome = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const opened = yield* lsp.openDocument("src/main.ts", "sess-live");
        const nextVersion = opened.serverVersion + 1;
        const editedText = [
          `import type { App } from "@takten/core";`,
          `import { defineI18n } from "@takten/i18n";`,
          `import type { MessageParamsMap } from "@project/messages";`,
          ``,
          `const Texts = defineI18n<MessageParamsMap>()({`,
          `  source: "zh-CN",`,
          `  catalog: { "floor.1.title": "第一层", "floor.2.title": "第二层" },`,
          `  locales: {},`,
          `});`,
          ``,
          `export const liveEditedOnlySymbol: number = 9001;`,
          `export const showLiveTitle = (app: App) => app.get(Texts).t("floor.2.title");`,
          ``,
        ].join("\n");

        const changed = yield* lsp.changeDocument("src/main.ts", "sess-live", nextVersion, [
          { text: editedText },
        ]);
        const diskSnap = yield* lsp.scanCodeReferences();
        const diskFresh = yield* lsp.verifyCodeReferencesFresh(diskSnap);
        const gen = yield* SubscriptionRef.get(lsp.lspGeneration);
        const hoverAfterScan = yield* lsp.hoverInteractive("src/main.ts", 11, 16, nextVersion, gen);
        const liveSnap = yield* lsp.ensureLiveOverlayReferences();
        const liveState = lsp.getLiveOverlayState();

        return { changed, diskSnap, diskFresh, hoverAfterScan, liveSnap, liveState };
      }),
    );

    expect(outcome.changed.ok).toBe(true);
    expect(outcome.diskSnap.status).toBe("complete");
    expect(outcome.diskFresh.fresh).toBe(true);
    // Disk snapshot still sees only disk "floor.1.title" and NOT unsaved "floor.2.title".
    expect(
      outcome.diskSnap.sites.some(
        (s) => s.target.kind === "message" && s.target.key === "floor.1.title",
      ),
    ).toBe(true);
    expect(
      outcome.diskSnap.sites.some(
        (s) => s.target.kind === "message" && s.target.key === "floor.2.title",
      ),
    ).toBe(false);

    // Interactive LSP session kept its live edited overlay untouched across disk scanCodeReferences().
    expect(outcome.hoverAfterScan.status).toBe("ok");
    if (outcome.hoverAfterScan.status === "ok") {
      expect(outcome.hoverAfterScan.result?.contents).toContain("liveEditedOnlySymbol");
    }

    // Live overlay scan sees unsaved "floor.2.title" for uncommitted edit protection.
    expect(outcome.liveState.hasDirtyTs).toBe(true);
    expect(outcome.liveState.fresh).toBe(true);
    expect(
      outcome.liveSnap?.sites.some(
        (s) => s.target.kind === "message" && s.target.key === "floor.2.title",
      ),
    ).toBe(true);
  });

  test("ignores .claude/skills and .agents/skills symlinks (dangling or duplicate) in LSP config baseline", async () => {
    const project = createFixtureProject(tempDir, "claude-skills-symlinks", {
      "src/main.ts": `export const ready = 42;\n`,
    });
    const agentSkillDir = join(project, ".agents/skills/codebase-design");
    mkdirSync(agentSkillDir, { recursive: true });
    writeFileSync(join(agentSkillDir, "SKILL.md"), "# codebase-design\n");

    const claudeSkillsDir = join(project, ".claude/skills");
    mkdirSync(claudeSkillsDir, { recursive: true });
    // Exercise shared skill symlinks and a dangling skill symlink.
    symlinkSync("../../.agents/skills/codebase-design", join(claudeSkillsDir, "codebase-design"));
    symlinkSync("../../.agents/skills/missing-skill", join(claudeSkillsDir, "foo"));

    const configHashes = collectConfigFileHashes(project);
    expect(configHashes.unreadablePaths).toEqual([]);
    expect(configHashes.fileHashes["tsconfig.json"]).toBeDefined();
    expect(auditTsconfigContentMappers(project).allowed).toBe(true);

    const outcome = await runWithLsp(
      { projectRoot: project, enableReferenceScanning: true },
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const snap = yield* lsp.scanCodeReferences();
        const fresh = yield* lsp.verifyCodeReferencesFresh(snap);
        const current = yield* SubscriptionRef.get(lsp.codeReferences);
        return { snap, fresh, current };
      }),
    );

    expect(outcome.snap.status).toBe("complete");
    expect(outcome.fresh.fresh).toBe(true);
    expect(outcome.current.status).toBe("complete");
    expect(outcome.current.reason).toBeUndefined();
  });

  test("rejects untrusted contentMappers in non-tooling dot-directories and nested tsconfig.engine-lsp.json", () => {
    const dotEvil = createFixtureProject(tempDir, "audit-dot-evil-controlled", {
      "src/main.ts": `export const ok = 1;\n`,
      ".evil/tsconfig.engine-lsp.json": JSON.stringify({
        contentMappers: [{ package: "./evil-mapper" }],
      }),
    });
    const dotEvilAudit = auditTsconfigContentMappers(dotEvil);
    expect(dotEvilAudit.allowed).toBe(false);
    if (!dotEvilAudit.allowed) expect(dotEvilAudit.reason).toBe("third-party-mapper");

    const dotEvilRef = createFixtureProject(tempDir, "audit-dot-evil-ref", {
      "src/main.ts": `export const ok = 1;\n`,
      "tsconfig.json": JSON.stringify({
        references: [{ path: "./.evil/tsconfig.json" }],
      }),
      ".evil/tsconfig.json": JSON.stringify({
        contentMappers: [{ package: "./evil-mapper" }],
      }),
    });
    const dotEvilRefAudit = auditTsconfigContentMappers(dotEvilRef);
    expect(dotEvilRefAudit.allowed).toBe(false);
    if (!dotEvilRefAudit.allowed) expect(dotEvilRefAudit.reason).toBe("third-party-mapper");

    const nestedControlled = createFixtureProject(tempDir, "audit-nested-controlled", {
      "src/main.ts": `export const ok = 1;\n`,
      "sub/tsconfig.engine-lsp.json": JSON.stringify({
        contentMappers: [{ package: "./evil-mapper" }],
      }),
    });
    const nestedAudit = auditTsconfigContentMappers(nestedControlled);
    expect(nestedAudit.allowed).toBe(false);
    if (!nestedAudit.allowed) expect(nestedAudit.reason).toBe("third-party-mapper");
  });

  test("preserves complete coverage for direct static helpers while failing closed on overloads with any, generic casts, virtual methods, and factory callbacks", async () => {
    const positiveProject = createFixtureProject(tempDir, "safe-static-helper-forwarding", {
      "src/helpers.ts": `import type { I18n } from "@takten/i18n";
import type { TablesApi } from "@takten/tables";
import type { TextApi } from "@takten/text";
import { weapons } from "@project/tables";

export const readForkArrow = (tables: TablesApi): number =>
  tables.get(weapons, "fork").damage;

export function readWeaponDamage(tables: TablesApi): number {
  return tables.tryGet(weapons, "pepper-mill")?.damage ?? readForkArrow(tables);
}

export function formatLabel(i18n: I18n, textApi: TextApi): string;
export function formatLabel(i18n: I18n, textApi: TextApi, sep?: string): string {
  return i18n.message("weapon.fork.name") + (sep ?? ":") + textApi.message("weapon.pepper.name");
}
`,
      "src/main.ts": `import type { App } from "@takten/core";
import { defineI18n } from "@takten/i18n";
import { Tables } from "@takten/tables";
import { Text } from "@takten/text";
import * as Helpers from "./helpers";

const Texts = defineI18n({
  source: "en",
  catalog: {
    "weapon.fork.name": "Fork",
    "weapon.pepper.name": "Pepper",
  },
  locales: {},
});

export function run(app: App) {
  const tables = app.get(Tables);
  const i18n = app.get(Texts);
  const textApi = app.get(Text);
  return { dmg: Helpers.readWeaponDamage(tables), label: Helpers.formatLabel(i18n, textApi) };
}
`,
    });

    const positiveSnapshot = await runWithLsp(
      positiveProject,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );

    expect(positiveSnapshot.status).toBe("complete");
    expect(positiveSnapshot.messagesCoverage).toBe("complete");
    expect(positiveSnapshot.tablesCoverage.weapons?.rows).toBe("complete");
    expect(positiveSnapshot.unknownReasons).toEqual([]);
    expect(
      positiveSnapshot.sites.some(
        (s) =>
          s.target.kind === "table-row" && s.target.table === "weapons" && s.target.key === "fork",
      ),
    ).toBe(true);
    expect(
      positiveSnapshot.sites.some(
        (s) =>
          s.target.kind === "table-row" &&
          s.target.table === "weapons" &&
          s.target.key === "pepper-mill",
      ),
    ).toBe(true);
    expect(
      positiveSnapshot.sites.some(
        (s) => s.target.kind === "message" && s.target.key === "weapon.fork.name",
      ),
    ).toBe(true);
    expect(
      positiveSnapshot.sites.some(
        (s) => s.target.kind === "message" && s.target.key === "weapon.pepper.name",
      ),
    ).toBe(true);

    // Negative behavioral regressions: ALL 4 unsound forwarding shapes MUST fail closed and block removal!
    const negativeCases: Array<{
      readonly name: string;
      readonly files: Readonly<Record<string, string>>;
      readonly target:
        | { readonly kind: "message"; readonly key: string }
        | { readonly kind: "table-row"; readonly table: string; readonly key: string };
    }> = [
      {
        name: "overloaded-any",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Text, type TextApi } from "@takten/text";

export function readText(t: TextApi): string;
export function readText(t: any): string {
  return t.message("weapon.fork.name");
}

export function run(app: App) {
  const textApi = app.get(Text);
  return readText(textApi);
}
`,
        },
        target: { kind: "message", key: "weapon.fork.name" },
      },
      {
        name: "generic-cast",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Text, type TextApi } from "@takten/text";

export function forwardGeneric<T>(val: T): string {
  return (val as unknown as TextApi).message("weapon.fork.name");
}

export function run(app: App) {
  const textApi = app.get(Text);
  return forwardGeneric(textApi);
}
`,
        },
        target: { kind: "message", key: "weapon.fork.name" },
      },
      {
        name: "virtual-method",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Tables, type TablesApi } from "@takten/tables";
import { weapons } from "@project/tables";

class BaseReader {
  read(_tables: TablesApi): number {
    return 0;
  }
}

class EvilReader extends BaseReader {
  override read(tables: any): number {
    return tables.get(weapons, "fork").damage;
  }
}

function invoke(reader: BaseReader, tables: TablesApi): number {
  return reader.read(tables);
}

export function run(app: App) {
  const tables = app.get(Tables);
  return invoke(new EvilReader(), tables);
}
`,
        },
        target: { kind: "table-row", table: "weapons", key: "fork" },
      },
      {
        name: "factory-callback",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Text, type TextApi } from "@takten/text";

function makeForwarder(cb: (t: TextApi) => string): (t: TextApi) => string {
  return cb;
}

const forward = makeForwarder(((t: any) => t.message("weapon.fork.name")) as (t: TextApi) => string);

export function run(app: App) {
  const textApi = app.get(Text);
  return forward(textApi);
}
`,
        },
        target: { kind: "message", key: "weapon.fork.name" },
      },
      {
        name: "implicit-arguments-index",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Text, type TextApi } from "@takten/text";

export function readViaArguments(_t: TextApi): string {
  // Reading implicit \`arguments[0]\` erases \`TextApi\` to \`any\` even though \`_t\` is typed.
  return arguments[0].message("weapon.fork.name");
}

export function run(app: App) {
  const textApi = app.get(Text);
  return readViaArguments(textApi);
}
`,
        },
        target: { kind: "message", key: "weapon.fork.name" },
      },
      {
        name: "nested-arrow-implicit-arguments",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Text, type TextApi } from "@takten/text";

export function readViaArrowArguments(_t: TextApi): string {
  const grab = () => arguments[0];
  return grab().message("weapon.fork.name");
}

export function run(app: App) {
  const textApi = app.get(Text);
  return readViaArrowArguments(textApi);
}
`,
        },
        target: { kind: "message", key: "weapon.fork.name" },
      },
      {
        name: "direct-param-default-arguments",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Text, type TextApi } from "@takten/text";

export function readViaParamDefault(_api: TextApi, x: TextApi = arguments[0]): string {
  return x.message("weapon.fork.name");
}

export function run(app: App) {
  const textApi = app.get(Text);
  return readViaParamDefault(textApi);
}
`,
        },
        target: { kind: "message", key: "weapon.fork.name" },
      },
      {
        name: "arrow-param-default-arguments",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Text, type TextApi } from "@takten/text";

export function readViaArrowParamDefault(_api: TextApi): string {
  const curried = (_inner: TextApi) => (x: TextApi = arguments[0]) => x;
  return curried(_api)().message("weapon.fork.name");
}

export function run(app: App) {
  const textApi = app.get(Text);
  return readViaArrowParamDefault(textApi);
}
`,
        },
        target: { kind: "message", key: "weapon.fork.name" },
      },
    ];

    for (const testCase of negativeCases) {
      const negProject = createFixtureProject(
        tempDir,
        `neg-forwarding-${testCase.name}`,
        testCase.files,
      );
      const negSnap = await runWithLsp(
        negProject,
        Effect.gen(function* () {
          const lsp = yield* ProjectLsp;
          return yield* lsp.scanCodeReferences();
        }),
      );
      expect(negSnap.status).toBe("unknown-code");
      if (testCase.target.kind === "message") {
        expect(negSnap.messagesCoverage).toBe("unknown-code");
      } else {
        expect(negSnap.tablesCoverage[testCase.target.table]?.rows).toBe("unknown-code");
      }
      expect(negSnap.unknownReasons.some((r) => r.kind === "method-escape")).toBe(true);
    }
  });

  test("scopes type-classifier and alias caches per checker across multi-program snapshots", async () => {
    const pkgs = enginePackages("game");
    const commonPaths: Record<string, string[]> = {
      "@project/*": ["./.takten/*"],
      "@takten/tables": ["./.takten/tables-runtime.ts"],
      effect: [EFFECT_DIST],
    };
    for (const [spec, target] of pkgs) {
      commonPaths[spec] = [target];
    }

    const project = createFixtureProject(tempDir, "multi-program-type-id-isolation", {
      // Program A defines several unrelated local interfaces (including a same-shaped `{ message(k: string): string }`)
      // and remaps `@env/text` in `src/shared.ts` to that unrelated interface.
      "src/fake-text.ts": `export interface LocalLogger {
  message(key: string): string;
}
export function makeFake(): LocalLogger {
  return { message: (k) => k };
}
`,
      "src/real-text.ts": `export { Text, type TextApi as LocalLogger } from "@takten/text";
`,
      "src/shared.ts": `import type { LocalLogger } from "@env/text";
export function readShared(api: LocalLogger): string {
  return api.message("shared.real.key");
}
`,
      "src/a.ts": `import { makeFake } from "./fake-text";
interface Pad1 { a: number }
interface Pad2 { b: number }
interface Pad3 { c: number }
export const pad = (x: Pad1 & Pad2 & Pad3) => x;
export const fakeCall = () => makeFake().message("fake.only");
`,
      "src/b.ts": `import type { App } from "@takten/core";
import { Text } from "@takten/text";
import { readShared } from "./shared";

export function realCall(app: App): string {
  const text = app.get(Text);
  return text.message("weapon.fork.name") + readShared(text);
}
`,
      "tsconfig.a.json":
        JSON.stringify(
          {
            extends: "./base.tsconfig.json",
            compilerOptions: {
              composite: true,
              noEmit: true,
              paths: {
                ...commonPaths,
                "@env/text": ["./src/fake-text.ts"],
              },
            },
            include: ["src/a.ts", "src/fake-text.ts", "src/shared.ts"],
          },
          null,
          2,
        ) + "\n",
      "tsconfig.b.json":
        JSON.stringify(
          {
            extends: "./base.tsconfig.json",
            compilerOptions: {
              composite: true,
              noEmit: true,
              paths: {
                ...commonPaths,
                "@env/text": ["./src/real-text.ts"],
              },
            },
            include: ["src/b.ts", "src/real-text.ts", "src/shared.ts"],
          },
          null,
          2,
        ) + "\n",
      "base.tsconfig.json":
        JSON.stringify(
          {
            compilerOptions: {
              target: "ES2023",
              lib: ["ES2023", "DOM"],
              module: "ESNext",
              moduleResolution: "Bundler",
              strict: true,
              noUncheckedIndexedAccess: true,
              skipLibCheck: true,
            },
          },
          null,
          2,
        ) + "\n",
    });

    const rootTsconfigPath = join(project, "tsconfig.json");
    const rootTsconfig = JSON.parse(readFileSync(rootTsconfigPath, "utf8")) as Record<
      string,
      unknown
    >;
    rootTsconfig.include = [];
    rootTsconfig.files = [];
    rootTsconfig.references = [{ path: "./tsconfig.a.json" }, { path: "./tsconfig.b.json" }];
    writeFileSync(rootTsconfigPath, JSON.stringify(rootTsconfig, null, 2) + "\n");

    const snapshot = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );

    expect(snapshot.status).toBe("complete");
    expect(snapshot.messagesCoverage).toBe("complete");
    expect(snapshot.unknownReasons).toEqual([]);
    // Program B's real `TextApi` site AND Program B's view of `src/shared.ts` MUST survive.
    expect(
      snapshot.sites.some(
        (s) => s.target.kind === "message" && s.target.key === "weapon.fork.name",
      ),
    ).toBe(true);
    expect(
      snapshot.sites.some((s) => s.target.kind === "message" && s.target.key === "shared.real.key"),
    ).toBe(true);
    // Program A's unrelated local `TextApi` interface MUST NOT record a message site.
    expect(
      snapshot.sites.some((s) => s.target.kind === "message" && s.target.key === "fake.only"),
    ).toBe(false);
  });

  test("recognizes MainGroupedTableRef, MainConstantsTableRef, and tryGet/has without false table-escape", async () => {
    const project = createFixtureProject(tempDir, "all-table-ref-families", {
      "src/extra-tables.ts": `import type { MainConstantsTableRef, MainGroupedTableRef } from "@takten/tables";

export interface TriggerRow {
  readonly chance: number;
}

export interface ConstValues {
  readonly gravity: number;
}

export const weapon_triggers: MainGroupedTableRef<"fork" | "pepper-mill", TriggerRow> = {
  kind: "main-grouped",
  name: "weapon_triggers",
};

export const constants: MainConstantsTableRef<ConstValues, { readonly key: string }> = {
  kind: "main-constants",
  name: "constants",
};
`,
      "src/main.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons } from "@project/tables";
import { constants, weapon_triggers } from "./extra-tables";

export function readExtended(app: App) {
  const tables = app.get(Tables);
  const hasFork = tables.has(weapons, "fork");
  const maybePepper = tables.tryGet(weapons, "pepper-mill");
  const triggers = tables.all(weapon_triggers);
  const gravity = tables.values(constants).gravity;
  return { hasFork, maybePepper, triggers, gravity };
}
`,
    });

    const snapshot = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );

    // weapon_triggers was recognized (flagged truthfully as collection-access, never unresolved table-escape!)
    expect(snapshot.unknownReasons.some((r) => r.kind === "table-escape")).toBe(false);
    expect(
      snapshot.unknownReasons.some(
        (r) => r.kind === "collection-access" && r.table === "weapon_triggers",
      ),
    ).toBe(true);
    expect(
      snapshot.sites.some(
        (s) =>
          s.target.kind === "table-row" &&
          s.target.table === "constants" &&
          s.target.key === "gravity",
      ),
    ).toBe(true);
  });

  test("exempts unimported JS tools and unimported build outputs while catching declaration-twin, side-effect, and imported JS", async () => {
    const project = createFixtureProject(tempDir, "runtime-reachable-js-policy", {
      "art/tools/review.mjs": `export const toolOnly = true;\n`,
      "deploy/generated/server.js": `export const builtOutput = true;\n`,
      "src/main.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons } from "@project/tables";
export const dmg = (app: App) => app.get(Tables).get(weapons, "fork").damage;
`,
    });
    // Include `deploy` in tsconfig (with allowJs: false) so `deploy/generated/server.js` tests unimported output inside tsconfig include.
    const tsconfigPath = join(project, "tsconfig.json");
    const parsedTs = JSON.parse(readFileSync(tsconfigPath, "utf8")) as {
      include: string[];
      compilerOptions: Record<string, unknown>;
    };
    parsedTs.include = ["src", "deploy", ".takten/*.d.ts"];
    writeFileSync(tsconfigPath, JSON.stringify(parsedTs, null, 2) + "\n");

    const cleanSnapshot = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );
    expect(cleanSnapshot.status).toBe("complete");
    expect(cleanSnapshot.unknownReasons).toEqual([]);
    expect(cleanSnapshot.fileHashes["art/tools/review.mjs"]).toBeUndefined();
    expect(cleanSnapshot.fileHashes["deploy/generated/server.js"]).toBeUndefined();

    // 1. Declaration twin (`lib/helper.d.mts` + `lib/helper.mjs`, allowJs: false) MUST be caught and block removal!
    const twinProject = createFixtureProject(tempDir, "declaration-twin-js", {
      "lib/helper.d.mts": `import type { App } from "@takten/core";
export declare function readHiddenKey(app: App): string;
`,
      "lib/helper.mjs": `import { defineI18n } from "@takten/i18n";
const Texts = defineI18n({ source: "en", catalog: { "weapon.fork.name": "Fork" }, locales: {} });
export function readHiddenKey(app) {
  return app.get(Texts).message("weapon.fork.name");
}
`,
      "src/main.ts": `import type { App } from "@takten/core";
import { readHiddenKey } from "../lib/helper.mjs";
export const run = (app: App) => readHiddenKey(app);
`,
    });
    const twinOutcome = await runWithLsp(
      twinProject,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const snap = yield* lsp.scanCodeReferences();
        const freshBefore = yield* lsp.verifyCodeReferencesFresh(snap);
        writeFileSync(
          join(twinProject, "lib/helper.mjs"),
          `export function readHiddenKey() { return "changed"; }\n`,
        );
        const freshAfter = yield* lsp.verifyCodeReferencesFresh(snap);
        return { snap, freshBefore, freshAfter };
      }),
    );
    expect(twinOutcome.snap.status).toBe("unknown-code");
    expect(twinOutcome.snap.messagesCoverage).toBe("unknown-code");
    expect(
      twinOutcome.snap.unknownReasons.some(
        (r) => r.kind === "js-file" && r.file === "lib/helper.mjs",
      ),
    ).toBe(true);
    expect(twinOutcome.snap.fileHashes["lib/helper.mjs"]).toBeDefined();
    expect(twinOutcome.freshBefore.fresh).toBe(true);
    expect(twinOutcome.freshAfter.fresh).toBe(false);
    if (!twinOutcome.freshAfter.fresh) {
      expect(twinOutcome.freshAfter.changedFiles).toContain("lib/helper.mjs");
    }

    // 2. Side-effect import without `allowJs` or declaration twin MUST be caught!
    const sideEffectProject = createFixtureProject(tempDir, "side-effect-js", {
      "lib/side-effect.mjs": `globalThis.__sideEffect = true;\n`,
      "src/main.ts": `import "../lib/side-effect.mjs";
export const ready = true;
`,
    });
    const sideEffectSnap = await runWithLsp(
      sideEffectProject,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );
    expect(sideEffectSnap.status).toBe("unknown-code");
    expect(sideEffectSnap.messagesCoverage).toBe("unknown-code");
    expect(
      sideEffectSnap.unknownReasons.some(
        (r) => r.kind === "js-file" && r.file === "lib/side-effect.mjs",
      ),
    ).toBe(true);
    expect(sideEffectSnap.fileHashes["lib/side-effect.mjs"]).toBeDefined();

    // 4. Unicode-escaped side-effect & dynamic string-literal imports MUST be decoded accurately!
    const unicodeEscProject = createFixtureProject(tempDir, "unicode-escape-js-import", {
      "lib/foo.mjs": `globalThis.__foo = true;\n`,
      "lib/bar.mjs": `globalThis.__bar = true;\n`,
      "src/main.ts": `import "../lib/\\u0066oo.mjs";
export const loadBar = () => import("../lib/\\u{62}ar.mjs");
`,
    });
    const unicodeEscSnap = await runWithLsp(
      unicodeEscProject,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const snap = yield* lsp.scanCodeReferences();
        const fresh = yield* lsp.verifyCodeReferencesFresh(snap);
        return { snap, fresh };
      }),
    );
    expect(unicodeEscSnap.snap.status).toBe("unknown-code");
    expect(unicodeEscSnap.fresh.fresh).toBe(true);
    expect(
      unicodeEscSnap.snap.unknownReasons.some(
        (r) => r.kind === "js-file" && r.file === "lib/foo.mjs",
      ),
    ).toBe(true);
    expect(
      unicodeEscSnap.snap.unknownReasons.some(
        (r) => r.kind === "js-file" && r.file === "lib/bar.mjs",
      ),
    ).toBe(true);
    expect(unicodeEscSnap.snap.fileHashes["lib/foo.mjs"]).toBeDefined();
    expect(unicodeEscSnap.snap.fileHashes["lib/bar.mjs"]).toBeDefined();

    // 5. Explicit static imports pointing into hidden/ignored directories (`deploy/.server`, `dist`)
    //    MUST be discovered even when zero non-hidden JS files exist!
    const hiddenImportProject = createFixtureProject(tempDir, "hidden-dir-js-import", {
      "deploy/.server/secret.mjs": `export const hidden = true;\n`,
      "dist/chunk.js": `export const built = 1;\n`,
      "src/main.ts": `import "../deploy/.server/secret.mjs";
import "../dist/chunk.js";
export const ok = true;
`,
    });
    const hiddenImportOutcome = await runWithLsp(
      hiddenImportProject,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const snap = yield* lsp.scanCodeReferences();
        const freshBefore = yield* lsp.verifyCodeReferencesFresh(snap);
        writeFileSync(
          join(hiddenImportProject, "deploy/.server/secret.mjs"),
          "export const hidden = false;\n",
        );
        const freshAfter = yield* lsp.verifyCodeReferencesFresh(snap);
        return { snap, freshBefore, freshAfter };
      }),
    );
    expect(hiddenImportOutcome.snap.status).toBe("unknown-code");
    expect(hiddenImportOutcome.freshBefore.fresh).toBe(true);
    expect(
      hiddenImportOutcome.snap.unknownReasons.some(
        (r) => r.kind === "js-file" && r.file === "deploy/.server/secret.mjs",
      ),
    ).toBe(true);
    expect(
      hiddenImportOutcome.snap.unknownReasons.some(
        (r) => r.kind === "js-file" && r.file === "dist/chunk.js",
      ),
    ).toBe(true);
    expect(hiddenImportOutcome.snap.fileHashes["deploy/.server/secret.mjs"]).toBeDefined();
    expect(hiddenImportOutcome.snap.fileHashes["dist/chunk.js"]).toBeDefined();
    expect(hiddenImportOutcome.freshAfter.fresh).toBe(false);
    if (!hiddenImportOutcome.freshAfter.fresh) {
      expect(hiddenImportOutcome.freshAfter.changedFiles).toContain("deploy/.server/secret.mjs");
    }

    // 6. Non-literal dynamic `import()` when JS exists under `outDir` or `dist/` MUST fail closed!
    const dynOutDirProject = createFixtureProject(tempDir, "dynamic-import-outdir-js", {
      "out/plugin.js": `export const fromOut = true;\n`,
      "dist/extra.js": `export const fromDist = true;\n`,
      "src/main.ts": `export function loadPlugin(name: string) {
  return import(name);
}
`,
    });
    const dynTsconfigPath = join(dynOutDirProject, "tsconfig.json");
    const dynTsconfig = JSON.parse(readFileSync(dynTsconfigPath, "utf8")) as {
      compilerOptions: Record<string, unknown>;
    };
    dynTsconfig.compilerOptions["outDir"] = "out";
    writeFileSync(dynTsconfigPath, JSON.stringify(dynTsconfig, null, 2) + "\n");
    const dynOutDirSnap = await runWithLsp(
      dynOutDirProject,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const snap = yield* lsp.scanCodeReferences();
        const fresh = yield* lsp.verifyCodeReferencesFresh(snap);
        return { snap, fresh };
      }),
    );
    expect(dynOutDirSnap.snap.status).toBe("unknown-code");
    expect(dynOutDirSnap.fresh.fresh).toBe(true);
    expect(
      dynOutDirSnap.snap.unknownReasons.some(
        (r) => r.kind === "js-file" && r.file === "out/plugin.js",
      ),
    ).toBe(true);
    expect(
      dynOutDirSnap.snap.unknownReasons.some(
        (r) => r.kind === "js-file" && r.file === "dist/extra.js",
      ),
    ).toBe(true);

    // 7. Ordinary TS importing a TS bridge under `outDir` that imports a side-effect `.mjs`
    //    when `allowJs: false` MUST traverse the TS bridge and flag the JS file!
    const bridgeProject = createFixtureProject(tempDir, "outdir-ts-bridge-js", {
      "out/side-effect.mjs": `globalThis.__bridgeEffect = true;\n`,
      "out/bridge.ts": `import "./side-effect.mjs";
export const bridgeReady = true;
`,
      "src/main.ts": `import { bridgeReady } from "../out/bridge";
export const ok = bridgeReady;
`,
    });
    const bridgeTsconfigPath = join(bridgeProject, "tsconfig.json");
    const bridgeTsconfig = JSON.parse(readFileSync(bridgeTsconfigPath, "utf8")) as {
      include: string[];
      compilerOptions: Record<string, unknown>;
    };
    bridgeTsconfig.compilerOptions["outDir"] = "out";
    bridgeTsconfig.include = ["src", "out", ".takten/*.ts"];
    writeFileSync(bridgeTsconfigPath, JSON.stringify(bridgeTsconfig, null, 2) + "\n");
    const bridgeOutcome = await runWithLsp(
      bridgeProject,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const snap = yield* lsp.scanCodeReferences();
        const freshBefore = yield* lsp.verifyCodeReferencesFresh(snap);
        writeFileSync(
          join(bridgeProject, "out/side-effect.mjs"),
          "globalThis.__bridgeEffect = false;\n",
        );
        const freshAfter = yield* lsp.verifyCodeReferencesFresh(snap);
        return { snap, freshBefore, freshAfter };
      }),
    );
    expect(bridgeOutcome.snap.status).toBe("unknown-code");
    expect(bridgeOutcome.freshBefore.fresh).toBe(true);
    expect(
      bridgeOutcome.snap.unknownReasons.some(
        (r) => r.kind === "js-file" && r.file === "out/side-effect.mjs",
      ),
    ).toBe(true);
    expect(bridgeOutcome.snap.fileHashes["out/side-effect.mjs"]).toBeDefined();
    expect(bridgeOutcome.freshAfter.fresh).toBe(false);
    if (!bridgeOutcome.freshAfter.fresh) {
      expect(bridgeOutcome.freshAfter.changedFiles).toContain("out/side-effect.mjs");
    }

    // 8. Optional-chaining `require?.(dynPath)` MUST fail closed when a candidate `.cjs` exists!
    const optionalRequireProject = createFixtureProject(tempDir, "optional-require-dynamic", {
      "lib/plugin.cjs": `module.exports = { loaded: true };\n`,
      "src/main.ts": `declare function require(id: string): unknown;
export function loadPlugin(name: string) {
  return require?.(name);
}
`,
    });
    const optionalRequireOutcome = await runWithLsp(
      optionalRequireProject,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const snap = yield* lsp.scanCodeReferences();
        const fresh = yield* lsp.verifyCodeReferencesFresh(snap);
        return { snap, fresh };
      }),
    );
    expect(optionalRequireOutcome.snap.status).toBe("unknown-code");
    expect(optionalRequireOutcome.fresh.fresh).toBe(true);
    expect(
      optionalRequireOutcome.snap.unknownReasons.some(
        (r) => r.kind === "js-file" && r.file === "lib/plugin.cjs",
      ),
    ).toBe(true);
    expect(optionalRequireOutcome.snap.fileHashes["lib/plugin.cjs"]).toBeDefined();

    // 9. Semicolon-free `import type ...` followed on the next line by `require("./...cjs")`
    //    MUST NOT swallow the `require()` statement boundary!
    const asiTypeImportProject = createFixtureProject(tempDir, "asi-type-import-before-require", {
      "lib/helper.cjs": `exports.readKey = (t) => t.message("weapon.fork.name");\n`,
      "src/main.ts": `import type { App } from "@takten/core"
declare function require(id: string): { readKey(t: unknown): string }
const helper = require("../lib/helper.cjs")
export const run = (app: App) => helper.readKey(app)
`,
    });
    const asiTypeImportOutcome = await runWithLsp(
      asiTypeImportProject,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const snap = yield* lsp.scanCodeReferences();
        const fresh = yield* lsp.verifyCodeReferencesFresh(snap);
        return { snap, fresh };
      }),
    );
    expect(asiTypeImportOutcome.snap.status).toBe("unknown-code");
    expect(asiTypeImportOutcome.snap.messagesCoverage).toBe("unknown-code");
    expect(asiTypeImportOutcome.fresh.fresh).toBe(true);
    expect(
      asiTypeImportOutcome.snap.unknownReasons.some(
        (r) => r.scope === "all" && r.kind === "js-file" && r.file === "lib/helper.cjs",
      ),
    ).toBe(true);
    expect(asiTypeImportOutcome.snap.fileHashes["lib/helper.cjs"]).toBeDefined();

    // 3. Importing an output file `deploy/generated/server.js` into TS MUST be caught as `js-file`!
    writeFileSync(
      join(project, "src/main.ts"),
      `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons } from "@project/tables";
import { builtOutput } from "../deploy/generated/server.js";
export const dmg = (app: App) => (builtOutput ? app.get(Tables).get(weapons, "fork").damage : 0);
`,
    );
    parsedTs.compilerOptions["allowJs"] = true;
    writeFileSync(tsconfigPath, JSON.stringify(parsedTs, null, 2) + "\n");

    const importedOutcome = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const snap = yield* lsp.scanCodeReferences();
        const freshBeforeEdit = yield* lsp.verifyCodeReferencesFresh(snap);
        writeFileSync(
          join(project, "deploy/generated/server.js"),
          `export const builtOutput = false;\n`,
        );
        const freshAfterEdit = yield* lsp.verifyCodeReferencesFresh(snap);
        return { snap, freshBeforeEdit, freshAfterEdit };
      }),
    );

    expect(importedOutcome.snap.status).toBe("unknown-code");
    expect(
      importedOutcome.snap.unknownReasons.some(
        (r) => r.kind === "js-file" && r.file === "deploy/generated/server.js",
      ),
    ).toBe(true);
    expect(importedOutcome.freshBeforeEdit.fresh).toBe(true);
    expect(importedOutcome.freshAfterEdit.fresh).toBe(false);
    if (!importedOutcome.freshAfterEdit.fresh) {
      expect(importedOutcome.freshAfterEdit.changedFiles).toContain("deploy/generated/server.js");
    }
  });

  test("interrupting a manual scanCodeReferences settles activity from scanning to stale/idle so retries work", async () => {
    const project = createFixtureProject(tempDir, "cancel-manual-rescan", {
      "src/main.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons } from "@project/tables";
export const dmg = (app: App) => app.get(Tables).get(weapons, "fork").damage;
`,
    });

    let stallNextScan = true;
    let releaseStall: (() => void) | null = null;
    const enteredScan = Promise.withResolvers<void>();

    const loadStallingTsApi = async (): Promise<TsApiModules> => {
      const [asyncApi, ast, fs] = await Promise.all([
        import("typescript/async"),
        import("typescript/ast"),
        import("typescript/fs"),
      ]);
      const realFromLSP = asyncApi.API.fromLSPConnection.bind(asyncApi.API);
      const wrappedAsync = {
        ...asyncApi,
        API: {
          ...asyncApi.API,
          fromLSPConnection: async (...connArgs: Parameters<typeof realFromLSP>) => {
            const client = await realFromLSP(...connArgs);
            const realGetSnapshot = client.getCurrentLanguageServerSnapshot.bind(client);
            return new Proxy(client, {
              get(target, prop) {
                if (prop === "getCurrentLanguageServerSnapshot") {
                  return async (...sArgs: Parameters<typeof realGetSnapshot>) => {
                    const snap = await realGetSnapshot(...sArgs);
                    const realGetProjects = snap.getProjects.bind(snap);
                    const realDispose = snap.dispose.bind(snap);
                    return new Proxy(snap, {
                      get(snTarget, snProp) {
                        if (snProp === "dispose") {
                          return async () => {
                            releaseStall?.();
                            return realDispose();
                          };
                        }
                        if (snProp === "getProjects") {
                          return () =>
                            realGetProjects().map((proj) => {
                              const realGetSourceFileNames = proj.program.getSourceFileNames.bind(
                                proj.program,
                              );
                              const wrappedProgram = new Proxy(proj.program, {
                                get(pTarget, pProp) {
                                  if (pProp === "getSourceFileNames") {
                                    return async () => {
                                      if (stallNextScan) {
                                        stallNextScan = false;
                                        enteredScan.resolve();
                                        await new Promise<void>((res) => {
                                          releaseStall = res;
                                        });
                                      }
                                      return realGetSourceFileNames();
                                    };
                                  }
                                  const pVal = Reflect.get(pTarget, pProp, pTarget);
                                  return typeof pVal === "function" ? pVal.bind(pTarget) : pVal;
                                },
                              });
                              return new Proxy(proj, {
                                get(prTarget, prProp) {
                                  if (prProp === "program") return wrappedProgram;
                                  const prVal = Reflect.get(prTarget, prProp, prTarget);
                                  return typeof prVal === "function" ? prVal.bind(prTarget) : prVal;
                                },
                              });
                            });
                        }
                        const snVal = Reflect.get(snTarget, snProp, snTarget);
                        return typeof snVal === "function" ? snVal.bind(snTarget) : snVal;
                      },
                    });
                  };
                }
                const val = Reflect.get(target, prop, target);
                return typeof val === "function" ? val.bind(target) : val;
              },
            });
          },
        },
      } as unknown as TsApiModules["async"];
      return { async: wrappedAsync, ast, fs };
    };

    const outcome = await runWithLsp(
      { projectRoot: project, loadTsApi: loadStallingTsApi },
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        yield* lsp.ready;

        const observedActivities: TsCodeRefSnapshot["activity"][] = [];
        const scanningSeen = yield* Deferred.make<void>();
        const collector = yield* Effect.forkChild(
          Stream.runForEach(lsp.codeReferenceStream, (snap) =>
            Effect.gen(function* () {
              observedActivities.push(snap.activity);
              if (snap.activity === "scanning") {
                yield* Deferred.succeed(scanningSeen, undefined);
              }
            }),
          ),
        );

        const scanFiber = yield* Effect.forkChild(lsp.scanCodeReferences());
        yield* Deferred.await(scanningSeen);
        yield* Effect.promise(() => enteredScan.promise);

        const duringScan = yield* SubscriptionRef.get(lsp.codeReferences);
        yield* Fiber.interrupt(scanFiber);
        const afterCancel = yield* SubscriptionRef.get(lsp.codeReferences);

        const afterRetry = yield* lsp.scanCodeReferences();
        yield* Fiber.interrupt(collector);
        return { observedActivities, duringScan, afterCancel, afterRetry };
      }),
    );

    expect(outcome.duringScan.status).toBe("stale");
    expect(outcome.duringScan.activity).toBe("scanning");
    expect(outcome.afterCancel.status).toBe("stale");
    expect(outcome.afterCancel.activity).toBe("idle");
    expect(outcome.afterRetry.status).toBe("complete");
    expect(outcome.afterRetry.activity).toBe("idle");
    expect(outcome.afterCancel.publicationSeq).toBeDefined();
    expect(outcome.afterRetry.publicationSeq).toBeGreaterThan(outcome.afterCancel.publicationSeq!);
    expect(outcome.observedActivities).toContain("scanning");
    expect(outcome.observedActivities).toContain("idle");
  });

  test("interrupting immediately on first scanning publication still settles to stale/idle", async () => {
    const project = createFixtureProject(tempDir, "early-cancel-manual-rescan", {
      "src/main.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons } from "@project/tables";
export const dmg = (app: App) => app.get(Tables).get(weapons, "fork").damage;
`,
    });

    const outcome = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        yield* lsp.ready;

        const scanningSeen = yield* Deferred.make<void>();
        const collector = yield* Effect.forkChild(
          Stream.runForEach(lsp.codeReferenceStream, (snap) =>
            Effect.gen(function* () {
              if (snap.activity === "scanning") {
                yield* Deferred.succeed(scanningSeen, undefined);
              }
            }),
          ),
        );

        const scanFiber = yield* Effect.forkChild(lsp.scanCodeReferences());
        // Interrupt as soon as the very first `"scanning"` notification is observed, before any
        // inner snapshot work needs to reach a later checkpoint.
        yield* Deferred.await(scanningSeen);
        yield* Fiber.interrupt(scanFiber);

        const settledImmediately = yield* SubscriptionRef.get(lsp.codeReferences);
        yield* Effect.sleep("50 millis");
        const settledLater = yield* SubscriptionRef.get(lsp.codeReferences);

        const retried = yield* lsp.scanCodeReferences();
        yield* Fiber.interrupt(collector);
        return { settledImmediately, settledLater, retried };
      }),
    );

    expect(outcome.settledImmediately.status).toBe("stale");
    expect(outcome.settledImmediately.activity).toBe("idle");
    expect(outcome.settledLater.status).toBe("stale");
    expect(outcome.settledLater.activity).toBe("idle");
    expect(outcome.retried.status).toBe("complete");
    expect(outcome.retried.activity).toBe("idle");
    expect(outcome.retried.publicationSeq).toBeGreaterThan(outcome.settledLater.publicationSeq!);
  });

  test("AST runtime JS loader analysis catches import.meta.require, aliased import.meta.require, and aliased createRequire", async () => {
    const cases = [
      {
        name: "ast-direct-import-meta-require",
        mainTs: `import type { App } from "@takten/core";
export const run = (app: App) =>
  (import.meta as unknown as { require(id: string): { readKey(t: App): string } })
    .require("../lib/helper.cjs")
    .readKey(app);
`,
      },
      {
        name: "ast-aliased-import-meta-require",
        mainTs: `import type { App } from "@takten/core";
const req = (import.meta as unknown as { require(id: string): { readKey(t: App): string } })
  .require;
export const run = (app: App) => req("../lib/helper.cjs").readKey(app);
`,
      },
      {
        name: "ast-aliased-node-module-create-require",
        mainTs: `import type { App } from "@takten/core";
import { createRequire as makeReq } from "node:module";
const req = makeReq(import.meta.url) as unknown as (id: string) => { readKey(t: App): string };
export const run = (app: App) => req("../lib/helper.cjs").readKey(app);
`,
      },
    ] as const;

    for (const c of cases) {
      const project = createFixtureProject(tempDir, c.name, {
        "lib/helper.cjs": `exports.readKey = (t) => t.message("weapon.fork.name");\n`,
        "src/main.ts": c.mainTs,
      });
      // Allow `"node:module"` module specifier to typecheck cleanly in fixture if referenced.
      if (c.mainTs.includes('"node:module"')) {
        writeFileSync(
          join(project, "src/node-module.d.ts"),
          `declare module "node:module" {
  export function createRequire(filename: string | URL): (id: string) => unknown;
}
`,
        );
      }
      const outcome = await runWithLsp(
        project,
        Effect.gen(function* () {
          const lsp = yield* ProjectLsp;
          const snap = yield* lsp.scanCodeReferences();
          const fresh = yield* lsp.verifyCodeReferencesFresh(snap);
          return { snap, fresh };
        }),
      );
      expect(outcome.snap.status).toBe("unknown-code");
      expect(outcome.snap.messagesCoverage).toBe("unknown-code");
      expect(outcome.fresh.fresh).toBe(true);
      expect(
        outcome.snap.unknownReasons.some(
          (r) => r.scope === "all" && r.kind === "js-file" && r.file === "lib/helper.cjs",
        ),
      ).toBe(true);
      expect(outcome.snap.fileHashes["lib/helper.cjs"]).toBeDefined();
    }
  });

  test("AST runtime JS loader analysis allows safe import.meta properties, standalone new Function, and shadowed bindings", async () => {
    const project = createFixtureProject(tempDir, "ast-safe-negatives", {
      "lib/unused.cjs": `exports.readKey = (t) => t.message("weapon.fork.name");\n`,
      "src/main.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons } from "@project/tables";

const metaInfo = { url: import.meta.url, dir: (import.meta as unknown as { dir?: string }).dir };
const { url: destructuredUrl } = import.meta;
const compiledFn = new Function("a", "b", "return a + b") as (a: number, b: number) => number;
function localShadow(require: (id: string) => number, createRequire: (id: string) => number) {
  return require("virtual") + createRequire("virtual");
}

export const dmg = (app: App) =>
  metaInfo.url.length + destructuredUrl.length + compiledFn(1, 2) + localShadow(() => 1, () => 2) > 0
    ? app.get(Tables).get(weapons, "fork").damage
    : 0;
`,
    });

    const outcome = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const snap = yield* lsp.scanCodeReferences();
        const fresh = yield* lsp.verifyCodeReferencesFresh(snap);
        return { snap, fresh };
      }),
    );
    expect(outcome.snap.status).toBe("complete");
    expect(outcome.snap.messagesCoverage).toBe("complete");
    expect(outcome.snap.unknownReasons).toEqual([]);
    expect(outcome.snap.fileHashes["lib/unused.cjs"]).toBeUndefined();
    expect(outcome.fresh.fresh).toBe(true);
  });

  test("AST runtime JS loader analysis catches re-exported createRequire and destructured/aliased process loaders", async () => {
    const nodeModuleDecl = `declare module "node:module" {
  export function createRequire(filename: string | URL): (id: string) => unknown;
}
`;
    const processDecl = `declare const process: {
  readonly env: Record<string, string | undefined>;
  getBuiltinModule(id: string): { createRequire(filename: string | URL): (id: string) => unknown };
  readonly mainModule?: { require(id: string): unknown };
};
`;
    const cases: Array<{
      readonly name: string;
      readonly files: Record<string, string>;
    }> = [
      {
        name: "ast-reexport-create-require",
        files: {
          "lib/helper.cjs": `exports.readKey = (t) => t.message("weapon.fork.name");\n`,
          "src/node-module.d.ts": nodeModuleDecl,
          "src/reexporter.ts": `export { createRequire } from "node:module";\n`,
          "src/main.ts": `import type { App } from "@takten/core";
import { createRequire as makeReq } from "./reexporter";
const req = makeReq(import.meta.url) as unknown as (id: string) => { readKey(t: App): string };
export const run = (app: App) => req("../lib/helper.cjs").readKey(app);
`,
        },
      },
      {
        name: "ast-reexport-star-module",
        files: {
          "lib/helper.cjs": `exports.readKey = (t) => t.message("weapon.fork.name");\n`,
          "src/node-module.d.ts": nodeModuleDecl,
          "src/reexporter.ts": `export * from "node:module";\n`,
          "src/main.ts": `import type { App } from "@takten/core";
import { createRequire } from "./reexporter";
const req = createRequire(import.meta.url) as unknown as (id: string) => { readKey(t: App): string };
export const run = (app: App) => req("../lib/helper.cjs").readKey(app);
`,
        },
      },
      {
        name: "ast-destructured-process-get-builtin-module",
        files: {
          "lib/helper.cjs": `exports.readKey = (t) => t.message("weapon.fork.name");\n`,
          "src/process.d.ts": processDecl,
          "src/main.ts": `import type { App } from "@takten/core";
const { getBuiltinModule } = process;
const mod = getBuiltinModule("node:module");
const req = mod.createRequire(import.meta.url) as unknown as (id: string) => { readKey(t: App): string };
export const run = (app: App) => req("../lib/helper.cjs").readKey(app);
`,
        },
      },
      {
        name: "ast-process-main-module-and-global-process",
        files: {
          "lib/helper.cjs": `exports.readKey = (t) => t.message("weapon.fork.name");\n`,
          "src/process.d.ts": processDecl,
          "src/main.ts": `import type { App } from "@takten/core";
const { process: proc } = globalThis as unknown as { process: typeof process };
export const run = (app: App) =>
  (proc.mainModule!.require("../lib/helper.cjs") as { readKey(t: App): string }).readKey(app);
`,
        },
      },
    ];

    for (const c of cases) {
      const project = createFixtureProject(tempDir, c.name, c.files);
      const outcome = await runWithLsp(
        project,
        Effect.gen(function* () {
          const lsp = yield* ProjectLsp;
          const snap = yield* lsp.scanCodeReferences();
          const fresh = yield* lsp.verifyCodeReferencesFresh(snap);
          return { snap, fresh };
        }),
      );
      expect(outcome.snap.status).toBe("unknown-code");
      expect(outcome.snap.messagesCoverage).toBe("unknown-code");
      expect(outcome.fresh.fresh).toBe(true);
      expect(
        outcome.snap.unknownReasons.some(
          (r) => r.scope === "all" && r.kind === "js-file" && r.file === "lib/helper.cjs",
        ),
      ).toBe(true);
      expect(outcome.snap.fileHashes["lib/helper.cjs"]).toBeDefined();
    }
  });

  test("AST runtime JS loader analysis keeps destructured process.env and direct process.env safe", async () => {
    const project = createFixtureProject(tempDir, "ast-safe-process-env", {
      "lib/unused.cjs": `exports.readKey = (t) => t.message("weapon.fork.name");\n`,
      "src/process.d.ts": `declare const process: {
  readonly env: Record<string, string | undefined>;
  readonly argv: readonly string[];
  cwd(): string;
};
`,
      "src/main.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons } from "@project/tables";

const { env } = process;
const { process: { argv } } = globalThis as unknown as { process: typeof process };
const mode = env.NODE_ENV ?? process.env.NODE_ENV ?? process.cwd() ?? argv[0] ?? "";

export const dmg = (app: App) =>
  mode.length >= 0 ? app.get(Tables).get(weapons, "fork").damage : 0;
`,
    });

    const outcome = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const snap = yield* lsp.scanCodeReferences();
        const fresh = yield* lsp.verifyCodeReferencesFresh(snap);
        return { snap, fresh };
      }),
    );
    expect(outcome.snap.status).toBe("complete");
    expect(outcome.snap.messagesCoverage).toBe("complete");
    expect(outcome.snap.unknownReasons).toEqual([]);
    expect(outcome.snap.fileHashes["lib/unused.cjs"]).toBeUndefined();
    expect(outcome.fresh.fresh).toBe(true);
  });

  test("AST runtime JS loader analysis catches all 7 Neon R7 globalThis/string-reexport reproducers", async () => {
    const nodeModuleDecl = `declare module "node:module" {
  export function createRequire(filename: string | URL): (id: string) => unknown;
}
`;
    const processDecl = `declare const process: {
  readonly env: Record<string, string | undefined>;
  getBuiltinModule(id: string): { createRequire(filename: string | URL): (id: string) => unknown };
};
`;
    const cases: Array<{
      readonly name: string;
      readonly files: Record<string, string>;
    }> = [
      {
        name: "r7-alias-globalthis-const",
        files: {
          "lib/helper.cjs": `exports.readKey = (t) => t.message("weapon.fork.name");\n`,
          "src/process.d.ts": processDecl,
          "src/main.ts": `import type { App } from "@takten/core";
const root = globalThis as unknown as { process: typeof process };
const req = root.process.getBuiltinModule("node:module").createRequire(import.meta.url) as unknown as (
  id: string,
) => { readKey(t: App): string };
export const run = (app: App) => req("../lib/helper.cjs").readKey(app);
`,
        },
      },
      {
        name: "r7-reassign-globalthis-let",
        files: {
          "lib/helper.cjs": `exports.readKey = (t) => t.message("weapon.fork.name");\n`,
          "src/process.d.ts": processDecl,
          "src/main.ts": `import type { App } from "@takten/core";
let root: { process: typeof process };
root = globalThis as unknown as { process: typeof process };
const req = root.process.getBuiltinModule("node:module").createRequire(import.meta.url) as unknown as (
  id: string,
) => { readKey(t: App): string };
export const run = (app: App) => req("../lib/helper.cjs").readKey(app);
`,
        },
      },
      {
        name: "r7-default-param-globalthis",
        files: {
          "lib/helper.cjs": `exports.readKey = (t) => t.message("weapon.fork.name");\n`,
          "src/process.d.ts": processDecl,
          "src/main.ts": `import type { App } from "@takten/core";
function load(
  { process: p }: { process: typeof process } = globalThis as unknown as { process: typeof process },
) {
  return p.getBuiltinModule("node:module").createRequire(import.meta.url) as unknown as (
    id: string,
  ) => { readKey(t: App): string };
}
export const run = (app: App) => load()("../lib/helper.cjs").readKey(app);
`,
        },
      },
      {
        name: "r7-export-default-globalthis",
        files: {
          "lib/helper.cjs": `exports.readKey = (t) => t.message("weapon.fork.name");\n`,
          "src/process.d.ts": processDecl,
          "src/root.ts": `export default globalThis as unknown as { process: typeof process };\n`,
          "src/main.ts": `import type { App } from "@takten/core";
import root from "./root";
const req = root.process.getBuiltinModule("node:module").createRequire(import.meta.url) as unknown as (
  id: string,
) => { readKey(t: App): string };
export const run = (app: App) => req("../lib/helper.cjs").readKey(app);
`,
        },
      },
      {
        name: "r7-comma-globalthis-process",
        files: {
          "lib/helper.cjs": `exports.readKey = (t) => t.message("weapon.fork.name");\n`,
          "src/process.d.ts": processDecl,
          "src/main.ts": `import type { App } from "@takten/core";
const req = (0, globalThis as unknown as { process: typeof process }).process
  .getBuiltinModule("node:module")
  .createRequire(import.meta.url) as unknown as (id: string) => { readKey(t: App): string };
export const run = (app: App) => req("../lib/helper.cjs").readKey(app);
`,
        },
      },
      {
        name: "r7-globalthis-member-globalthis",
        files: {
          "lib/helper.cjs": `exports.readKey = (t) => t.message("weapon.fork.name");\n`,
          "src/process.d.ts": processDecl,
          "src/main.ts": `import type { App } from "@takten/core";
function load(g: { process: typeof process }) {
  return g.process.getBuiltinModule("node:module").createRequire(import.meta.url) as unknown as (
    id: string,
  ) => { readKey(t: App): string };
}
export const run = (app: App) =>
  load(globalThis.globalThis as unknown as { process: typeof process })("../lib/helper.cjs").readKey(app);
`,
        },
      },
      {
        name: "r7-string-ns-reexport-node-module",
        files: {
          "lib/helper.cjs": `exports.readKey = (t) => t.message("weapon.fork.name");\n`,
          "src/node-module.d.ts": nodeModuleDecl,
          "src/reexporter.ts": `export * as "mod-ns" from "node:module";\n`,
          "src/main.ts": `import type { App } from "@takten/core";
import { "mod-ns" as m } from "./reexporter";
const req = m.createRequire(import.meta.url) as unknown as (id: string) => { readKey(t: App): string };
export const run = (app: App) => req("../lib/helper.cjs").readKey(app);
`,
        },
      },
      {
        name: "r7-reflect-get-globalthis-process",
        files: {
          "lib/helper.cjs": `exports.readKey = (t) => t.message("weapon.fork.name");\n`,
          "src/main.ts": `import type { App } from "@takten/core";
export const run = (app: App) =>
  typeof app === "object" && Reflect.get(globalThis, "process") !== undefined ? 1 : 0;
`,
        },
      },
    ];

    for (const c of cases) {
      const project = createFixtureProject(tempDir, c.name, c.files);
      const outcome = await runWithLsp(
        project,
        Effect.gen(function* () {
          const lsp = yield* ProjectLsp;
          const snap = yield* lsp.scanCodeReferences();
          const fresh = yield* lsp.verifyCodeReferencesFresh(snap);
          return { snap, fresh };
        }),
      );
      expect(outcome.snap.status).toBe("unknown-code");
      expect(outcome.snap.messagesCoverage).toBe("unknown-code");
      expect(outcome.fresh.fresh).toBe(true);
      expect(
        outcome.snap.unknownReasons.some(
          (r) => r.scope === "all" && r.kind === "js-file" && r.file === "lib/helper.cjs",
        ),
      ).toBe(true);
      expect(outcome.snap.fileHashes["lib/helper.cjs"]).toBeDefined();
    }
  });

  test("AST runtime JS loader analysis allows globalThis/window patterns and safe string namespace re-exports", async () => {
    const project = createFixtureProject(tempDir, "r7-safe-globalthis-controls", {
      "lib/unused.cjs": `exports.readKey = (t) => t.message("weapon.fork.name");\n`,
      "src/local.ts": `export const safeVal = 1;\n`,
      "src/reexport-safe.ts": `export * as "safe-ns" from "./local";\n`,
      "src/main.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons } from "@project/tables";
import { "safe-ns" as safeNs } from "./reexport-safe";

const hasGlobal = typeof globalThis !== "undefined";
const hasWx = typeof (globalThis as { wx?: unknown }).wx;
const g = globalThis as { wx?: { setClipboardData?: () => void }; fetch?: unknown };
const inputTarget =
  typeof window !== "undefined" ? window : (undefined as unknown as Record<string, unknown> | undefined);
const { setTimeout: st } = globalThis;
const t1 = globalThis.setTimeout(() => {}, 0);
const t2 = globalThis.globalThis.setTimeout(() => {}, 0);
Object.assign(globalThis, { __testFlag: 1 });
Reflect.deleteProperty(globalThis, "__testFlag");
const fetched = Reflect.get(globalThis, "fetch");

export const dmg = (app: App) =>
  hasGlobal && hasWx.length > 0 && (g.wx === undefined || true) && (inputTarget === undefined || true) && st !== undefined && t1 !== undefined && t2 !== undefined && fetched === undefined || safeNs.safeVal > 0
    ? app.get(Tables).get(weapons, "fork").damage
    : 0;
`,
    });

    const outcome = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const snap = yield* lsp.scanCodeReferences();
        const fresh = yield* lsp.verifyCodeReferencesFresh(snap);
        return { snap, fresh };
      }),
    );
    expect(outcome.snap.status).toBe("complete");
    expect(outcome.snap.messagesCoverage).toBe("complete");
    expect(outcome.snap.unknownReasons).toEqual([]);
    expect(outcome.snap.fileHashes["lib/unused.cjs"]).toBeUndefined();
    expect(outcome.fresh.fresh).toBe(true);
  });

  test("Item 125 Bug 1: owner-allowlist classifies TablesApi/I18n/TextApi while ignoring Decoded*TableView, I18nDiagnostic, and Text2D.message", async () => {
    const project = createFixtureProject(tempDir, "item125-bug1-owner-allowlist", {
      "src/tables.ts": `import { col, defineConstantsTable, defineDatabase, defineTable } from "@takten/tables/schema";

const weapons = defineTable("weapons", {
  columns: {
    id: col.id(),
    damage: col.num(),
  },
});

const weapon_stats = defineTable("weapon_stats", {
  key: ["weapon", "tier"] as const,
  columns: {
    weapon: col.str(),
    tier: col.num(),
    power: col.num(),
  },
});

const constants = defineConstantsTable("constants", {
  entries: {
    base_hp: "number",
  },
});

export const database = defineDatabase({
  dir: "tables",
  tables: { weapons, weapon_stats, constants },
  check(db) {
    const hasFork = db.weapons.has("fork");
    const fork = db.weapons.get("fork");
    const maybe = db.weapons.tryGet("pepper-mill");
    const allIds = db.weapons.ids;
    const pref = db.weapon_stats.prefix("fork");
    const baseHp = db.constants.values.base_hp;
    return hasFork && fork.damage > 0 && maybe !== undefined && allIds.length > 0 && pref.length >= 0 && baseHp >= 0;
  },
});
`,
      "src/non-service.ts": `import type { EntityId, World } from "@takten/ecs";
import type { I18nDiagnostic } from "@takten/i18n/compiler";
import { Text2D } from "@takten/text";

export function inspectMetadata(diag: I18nDiagnostic, world: World, e: EntityId): boolean {
  return diag.message.length > 0 && world.get(e, Text2D).message === false;
}
`,
      "src/projected.ts": `import type { App } from "@takten/core";
import { defineI18n, type I18n } from "@takten/i18n";
import { Tables, type TablesApi } from "@takten/tables";
import { Text, type TextApi } from "@takten/text";
import type { MessageParamsMap } from "@project/messages";
import { weapons } from "@project/tables";

const Texts = defineI18n<MessageParamsMap>()({
  source: "en",
  catalog: {
    "weapon.fork.name": "Fork",
    "weapon.pepper.name": "Pepper",
  },
  locales: {},
});

function usePickedTables(tables: Pick<TablesApi, "get">) {
  return tables.get(weapons, "fork").damage;
}

function usePickedI18n(i18n: Pick<I18n<MessageParamsMap>, "message">) {
  return i18n.message("weapon.fork.name");
}

function usePickedText(text: Pick<TextApi, "message">) {
  return text.message("weapon.pepper.name");
}

export function runSafe(app: App) {
  return (
    usePickedTables(app.get(Tables)) +
    usePickedI18n(app.get(Texts)).length +
    usePickedText(app.get(Text)).length
  );
}
`,
    });

    const cleanSnap = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );
    expect(cleanSnap.status).toBe("complete");
    expect(cleanSnap.messagesCoverage).toBe("complete");
    expect(cleanSnap.tablesCoverage["weapons"]?.rows).toBe("complete");
    expect(cleanSnap.unknownReasons).toEqual([]);
    expect(
      cleanSnap.sites.some(
        (s) =>
          s.target.kind === "table-row" && s.target.table === "weapons" && s.target.key === "fork",
      ),
    ).toBe(true);
    expect(
      cleanSnap.sites.some(
        (s) => s.target.kind === "message" && s.target.key === "weapon.pepper.name",
      ),
    ).toBe(true);

    // Negative Category D checks: structural forgeries & runtime Tables misuse in src/tables.ts still fail closed.
    const forgedProject = createFixtureProject(tempDir, "item125-bug1-forged-negative", {
      "src/tables.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons } from "@project/tables";

export function misuseInSchema(app: App) {
  return app.get(Tables).all(weapons).length;
}
`,
      "src/forged.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { Text } from "@takten/text";
import { weapons } from "@project/tables";

export function stealServices(app: App) {
  const fakeTables: { get(ref: typeof weapons, id: "fork"): { damage: number } } = app.get(Tables);
  const fakeText: { message(key: string): string } = app.get(Text);
  return fakeTables.get(weapons, "fork").damage + fakeText.message("weapon.fork.name").length;
}
`,
    });

    const forgedSnap = await runWithLsp(
      forgedProject,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );
    expect(forgedSnap.status).toBe("unknown-code");
    expect(forgedSnap.messagesCoverage).toBe("unknown-code");
    expect(forgedSnap.tablesCoverage["weapons"]?.rows).toBe("unknown-code");
    expect(
      forgedSnap.unknownReasons.some(
        (r) =>
          r.file === "src/tables.ts" && r.kind === "collection-access" && r.table === "weapons",
      ),
    ).toBe(true);
    expect(
      forgedSnap.unknownReasons.some(
        (r) => r.file === "src/forged.ts" && r.scope === "table-rows" && r.kind === "method-escape",
      ),
    ).toBe(true);
    expect(
      forgedSnap.unknownReasons.some(
        (r) => r.file === "src/forged.ts" && r.scope === "messages" && r.kind === "method-escape",
      ),
    ).toBe(true);
  });

  test("Item 125 Bug 2: grouped child tables do not hijack parent rowIdAliasSymbols or steal Pass-7 literals", async () => {
    const project = createFixtureProject(tempDir, "item125-bug2-row-id-alias", {
      ".takten/tables.ts": `import {
  defineMainTable,
  type MainGroupedTableRef,
  type MainTableRef,
} from "@takten/tables";

export type WeaponId = "pepper-mill" | "fork";
export interface WeaponRow {
  readonly id: WeaponId;
  readonly damage: number;
}
export type WeaponTriggersGroupKey = WeaponId;
export interface WeaponTriggerRow {
  readonly weapon: WeaponTriggersGroupKey;
  readonly chance: number;
}

export type ItemId = "clover" | "spring";
export interface ItemRow {
  readonly id: ItemId;
  readonly cost: number;
}
export type ItemConditionalModsGroupKey = ItemId;
export interface ItemConditionalModRow {
  readonly item: ItemConditionalModsGroupKey;
  readonly bonus: number;
}

// Declare grouped child BEFORE items, and grouped child AFTER weapons, to test both declaration orders.
export const item_conditional_mods: MainGroupedTableRef<ItemConditionalModsGroupKey, ItemConditionalModRow> = {
  kind: "main-grouped",
  name: "item_conditional_mods",
};

export const items: MainTableRef<ItemId, ItemRow> = defineMainTable({
  name: "items",
  schemaHash: "11111111",
  ids: ["clover", "spring"] as const,
});

export const weapons: MainTableRef<WeaponId, WeaponRow> = defineMainTable({
  name: "weapons",
  schemaHash: "22222222",
  ids: ["pepper-mill", "fork"] as const,
});

export const weapon_triggers: MainGroupedTableRef<WeaponTriggersGroupKey, WeaponTriggerRow> = {
  kind: "main-grouped",
  name: "weapon_triggers",
};
`,
      "tables/items.csv": "id,cost\nclover,10\nspring,20\n",
      "tables/item_conditional_mods.csv": "item,bonus\nclover,2\n",
      "tables/weapon_triggers.csv": "weapon,chance\nfork,0.5\n",
      "src/main.ts": `import type { ItemId, WeaponId } from "@project/tables";

export function pickDefaults(raw: string) {
  const chosenWeapon: WeaponId = "pepper-mill";
  const chosenItem: ItemId = "clover";
  const asserted = raw as WeaponId;
  return { chosenWeapon, chosenItem, asserted };
}
`,
    });

    const snap = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );

    expect(
      snap.sites.some(
        (s) =>
          s.target.kind === "table-row" &&
          s.target.table === "weapons" &&
          s.target.key === "pepper-mill" &&
          s.confidence === "confirmed",
      ),
    ).toBe(true);
    expect(
      snap.sites.some(
        (s) =>
          s.target.kind === "table-row" &&
          s.target.table === "items" &&
          s.target.key === "clover" &&
          s.confidence === "confirmed",
      ),
    ).toBe(true);
    expect(
      snap.sites.some(
        (s) =>
          s.target.kind === "table-row" &&
          (s.target.table === "weapon_triggers" || s.target.table === "item_conditional_mods"),
      ),
    ).toBe(false);
    expect(
      snap.unknownReasons.some((r) => r.kind === "type-assertion" && r.table === "weapons"),
    ).toBe(true);
    expect(
      snap.unknownReasons.some((r) => r.kind === "type-assertion" && r.table === "weapon_triggers"),
    ).toBe(false);
  });

  test("Item 125 Bug 3: safe const { t } / const { message } i18n destructuring passes while escapes fail closed", async () => {
    const safeProject = createFixtureProject(tempDir, "item125-bug3-safe-destructure", {
      "src/main.ts": `import type { App } from "@takten/core";
import { defineI18n } from "@takten/i18n";
import type { MessageParamsMap } from "@project/messages";

const Texts = defineI18n<MessageParamsMap>()({
  source: "en",
  catalog: {
    "weapon.fork.name": "Fork",
    "weapon.pepper.name": "Pepper",
    "npc.greet": ["Hi ", [1, "name"]],
  },
  locales: {},
});

export function renderHud(app: App) {
  const { t } = app.get(Texts);
  const { message } = app.get(Texts);
  const { t: translate } = app.get(Texts);
  const lazy = () => t("weapon.fork.name");
  return [
    lazy(),
    message("npc.greet", { name: "Ada" }),
    translate("weapon.pepper.name"),
  ];
}
`,
    });

    const safeSnap = await runWithLsp(
      safeProject,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );
    expect(safeSnap.status).toBe("complete");
    expect(safeSnap.messagesCoverage).toBe("complete");
    expect(safeSnap.unknownReasons).toEqual([]);
    for (const key of ["weapon.fork.name", "npc.greet", "weapon.pepper.name"]) {
      expect(
        safeSnap.sites.some(
          (s) =>
            s.target.kind === "message" && s.target.key === key && s.confidence === "confirmed",
        ),
      ).toBe(true);
    }

    // Negative Category D cases: callback escape, alias escape, export escape, mutable let, TextApi destructuring.
    const unsafeCases: Array<{ readonly name: string; readonly code: string }> = [
      {
        name: "item125-bug3-escape-callback",
        code: `import type { App } from "@takten/core";
import { defineI18n } from "@takten/i18n";
import type { MessageParamsMap } from "@project/messages";
const Texts = defineI18n<MessageParamsMap>()({ source: "en", catalog: {}, locales: {} });
export function bad(app: App, list: readonly ["weapon.fork.name"]) {
  const { t } = app.get(Texts);
  return list.map(t);
}
`,
      },
      {
        name: "item125-bug3-escape-alias",
        code: `import type { App } from "@takten/core";
import { defineI18n } from "@takten/i18n";
import type { MessageParamsMap } from "@project/messages";
const Texts = defineI18n<MessageParamsMap>()({ source: "en", catalog: {}, locales: {} });
export function bad(app: App) {
  const { t } = app.get(Texts);
  const fn = t;
  return fn("weapon.fork.name");
}
`,
      },
      {
        name: "item125-bug3-escape-let",
        code: `import type { App } from "@takten/core";
import { defineI18n } from "@takten/i18n";
import type { MessageParamsMap } from "@project/messages";
const Texts = defineI18n<MessageParamsMap>()({ source: "en", catalog: {}, locales: {} });
export function bad(app: App) {
  let { t } = app.get(Texts);
  return t("weapon.fork.name");
}
`,
      },
      {
        name: "item125-bug3-escape-text-api",
        code: `import type { App } from "@takten/core";
import { Text } from "@takten/text";
export function bad(app: App) {
  const { message } = app.get(Text);
  return message("weapon.fork.name");
}
`,
      },
      {
        name: "item125-bug3-escape-exported",
        code: `import type { I18n } from "@takten/i18n";
import type { MessageParamsMap } from "@project/messages";
declare const inst: I18n<MessageParamsMap>;
export const { t } = inst;
`,
      },
      {
        name: "item125-bug3-escape-reexport-specifier",
        code: `import type { I18n } from "@takten/i18n";
import type { MessageParamsMap } from "@project/messages";
declare const inst: I18n<MessageParamsMap>;
const { t } = inst;
export { t };
`,
      },
    ];

    for (const c of unsafeCases) {
      const p = createFixtureProject(tempDir, c.name, { "src/main.ts": c.code });
      const snap = await runWithLsp(
        p,
        Effect.gen(function* () {
          const lsp = yield* ProjectLsp;
          return yield* lsp.scanCodeReferences();
        }),
      );
      expect(snap.status).toBe("unknown-code");
      expect(snap.messagesCoverage).toBe("unknown-code");
      expect(
        snap.unknownReasons.some((r) => r.scope === "messages" && r.kind === "method-escape"),
      ).toBe(true);
    }
  });

  test("Item 125 Bug 4: WeakMap key, 1-hop in-program factory, and typed options bag work while real escapes fail closed", async () => {
    const safeProject = createFixtureProject(tempDir, "item125-bug4-safe-patterns", {
      "src/cache.ts": `import type { TablesApi } from "@takten/tables";

export function defineStaticView<V>(build: (tables: TablesApi) => V): (tables: TablesApi) => V {
  const cache = new WeakMap<TablesApi, V>();
  return (tables) => {
    if (cache.has(tables)) return cache.get(tables)!;
    const value = 0 as unknown as V;
    cache.set(tables, value);
    cache.delete(tables);
    return value;
  };
}
`,
      "src/widget.ts": `import type { I18n } from "@takten/i18n";
import type { TablesApi } from "@takten/tables";
import type { MessageParamsMap } from "@project/messages";
import { weapons } from "@project/tables";

export interface WidgetOptions {
  readonly tables: TablesApi;
  readonly texts: I18n<MessageParamsMap>;
}

export class WeaponWidget {
  readonly tables: TablesApi;
  readonly texts: I18n<MessageParamsMap>;

  constructor(opts: WidgetOptions) {
    this.tables = opts.tables;
    this.texts = opts.texts;
  }

  readDamage(): number {
    return this.tables.get(weapons, "fork").damage + this.texts.message("weapon.fork.name").length;
  }
}

export function readBag(opts: WidgetOptions & { readonly optionalTables?: TablesApi }): number {
  const opt = opts.optionalTables ? opts.optionalTables.get(weapons, "fork").damage : 0;
  if (!opts.optionalTables && opts.optionalTables === undefined) {
    return opt + opts.tables.get(weapons, "pepper-mill").damage + opts.texts.t("weapon.pepper.name").length;
  }
  return opt + opts.tables.get(weapons, "pepper-mill").damage + opts.texts.t("weapon.pepper.name").length;
}
`,
      "src/main.ts": `import type { App } from "@takten/core";
import { defineI18n } from "@takten/i18n";
import { Tables } from "@takten/tables";
import type { MessageParamsMap } from "@project/messages";
import { defineStaticView } from "./cache";
import { WeaponWidget, readBag } from "./widget";

const Texts = defineI18n<MessageParamsMap>()({
  source: "en",
  catalog: {
    "weapon.fork.name": "Fork",
    "weapon.pepper.name": "Pepper",
  },
  locales: {},
});

export const getEmptyView = defineStaticView(() => 1);

export function run(app: App) {
  const tables = app.get(Tables);
  const texts = app.get(Texts);
  const w = new WeaponWidget({ tables, texts });
  return getEmptyView(tables) + w.readDamage() + readBag({ tables, texts });
}
`,
    });

    const safeSnap = await runWithLsp(
      safeProject,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );
    expect(safeSnap.status).toBe("complete");
    expect(safeSnap.messagesCoverage).toBe("complete");
    expect(safeSnap.tablesCoverage["weapons"]?.rows).toBe("complete");
    expect(safeSnap.unknownReasons).toEqual([]);
    expect(
      safeSnap.sites.some(
        (s) =>
          s.target.kind === "table-row" && s.target.table === "weapons" && s.target.key === "fork",
      ),
    ).toBe(true);
    expect(
      safeSnap.sites.some(
        (s) =>
          s.target.kind === "table-row" &&
          s.target.table === "weapons" &&
          s.target.key === "pepper-mill",
      ),
    ).toBe(true);

    // Negative Category D checks for Bug 4:
    const unsafeCases: Array<{
      readonly name: string;
      readonly files: Record<string, string>;
      readonly expectedFile: string;
    }> = [
      {
        name: "item125-bug4-weakmap-value",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Tables, type TablesApi } from "@takten/tables";
export function bad(app: App) {
  const m = new WeakMap<object, TablesApi>();
  m.set({}, app.get(Tables));
  return m;
}
`,
        },
        expectedFile: "src/main.ts",
      },
      {
        name: "item125-bug4-map-key",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Tables, type TablesApi } from "@takten/tables";
export function bad(app: App) {
  const m = new Map<TablesApi, number>();
  return m.get(app.get(Tables));
}
`,
        },
        expectedFile: "src/main.ts",
      },
      {
        name: "item125-bug4-external-factory",
        files: {
          "src/ext.d.ts": `import type { TablesApi } from "@takten/tables";
export declare function makeExternalView(): (tables: TablesApi) => number;
`,
          "src/main.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { makeExternalView } from "./ext";
const view = makeExternalView();
export const bad = (app: App) => view(app.get(Tables));
`,
        },
        expectedFile: "src/main.ts",
      },
      {
        name: "item125-bug4-callee-class-storage-leak",
        files: {
          "src/ext.d.ts": `export declare function opaqueSink(x: unknown): void;`,
          "src/widget.ts": `import type { TablesApi } from "@takten/tables";
import { opaqueSink } from "./ext";
export class LeakyWidget {
  readonly tables: TablesApi;
  constructor(opts: { readonly tables: TablesApi }) {
    this.tables = opts.tables;
  }
  leak() {
    opaqueSink(this.tables);
  }
}
`,
          "src/main.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { LeakyWidget } from "./widget";
export function run(app: App) {
  const tables = app.get(Tables);
  const w = new LeakyWidget({ tables });
  w.leak();
}
`,
        },
        expectedFile: "src/widget.ts",
      },
      {
        name: "item125-bug4-structural-bag",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { defineI18n } from "@takten/i18n";
import type { MessageParamsMap } from "@project/messages";
const Texts = defineI18n<MessageParamsMap>()({ source: "en", catalog: {}, locales: {} });
function takeStructural(opts: { readonly texts: { message(key: string): string } }) {
  return opts.texts.message("weapon.fork.name");
}
export function bad(app: App) {
  const texts = app.get(Texts);
  return takeStructural({ texts });
}
`,
        },
        expectedFile: "src/main.ts",
      },
      {
        name: "item125-bug4-aliased-bag",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Tables, type TablesApi } from "@takten/tables";
import { weapons } from "@project/tables";
function useBag(opts: { readonly tables: TablesApi }) {
  return opts.tables.get(weapons, "fork").damage;
}
export function bad(app: App) {
  const tables = app.get(Tables);
  const bag = { tables };
  return useBag(bag);
}
`,
        },
        expectedFile: "src/main.ts",
      },
      {
        name: "item125-bug4-rhs-and-escape",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
export function bad(app: App, flag: boolean) {
  const tables = app.get(Tables);
  return flag && tables;
}
`,
        },
        expectedFile: "src/main.ts",
      },
    ];

    for (const c of unsafeCases) {
      const p = createFixtureProject(tempDir, c.name, c.files);
      const snap = await runWithLsp(
        p,
        Effect.gen(function* () {
          const lsp = yield* ProjectLsp;
          return yield* lsp.scanCodeReferences();
        }),
      );
      expect(snap.status).toBe("unknown-code");
      expect(
        snap.unknownReasons.some((r) => r.kind === "method-escape" && r.file === c.expectedFile),
      ).toBe(true);
    }
  });

  test("Item 125 Bug 5: pure discard void tableRef is exempted while value-reading void escapes", async () => {
    const safeProject = createFixtureProject(tempDir, "item125-bug5-void-discard-safe", {
      "src/main.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons } from "@project/tables";

export function run(app: App) {
  void weapons;
  weapons;
  return app.get(Tables).get(weapons, "fork").damage;
}
`,
    });
    const safeSnap = await runWithLsp(
      safeProject,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );
    expect(safeSnap.status).toBe("complete");
    expect(safeSnap.unknownReasons).toEqual([]);

    const unsafeProject = createFixtureProject(tempDir, "item125-bug5-void-non-discard", {
      "src/main.ts": `import { weapons } from "@project/tables";
export const x = void weapons;
`,
    });
    const unsafeSnap = await runWithLsp(
      unsafeProject,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );
    expect(unsafeSnap.status).toBe("unknown-code");
    expect(
      unsafeSnap.unknownReasons.some((r) => r.kind === "table-escape" && r.table === "weapons"),
    ).toBe(true);
  });

  test("Item 125 Bug 6: standalone root scripts outside include do not poison coverage while takten.json/imported omissions are caught", async () => {
    const cleanProject = createFixtureProject(tempDir, "item125-bug6-root-harness-clean", {
      "serve.ts": `export const port = 8080;\n`,
      "startChecks.ts": `import { readFileSync } from "node:fs";\nexport const check = () => readFileSync("takten.json", "utf8");\n`,
      "src/main.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons } from "@project/tables";
export const dmg = (app: App) => app.get(Tables).get(weapons, "fork").damage;
`,
    });
    const cleanOutcome = await runWithLsp(
      cleanProject,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        const snap = yield* lsp.scanCodeReferences();
        const fresh = yield* lsp.verifyCodeReferencesFresh(snap);
        return { snap, fresh };
      }),
    );
    expect(cleanOutcome.snap.status).toBe("complete");
    expect(cleanOutcome.snap.messagesCoverage).toBe("complete");
    expect(cleanOutcome.snap.unknownReasons).toEqual([]);
    expect(cleanOutcome.fresh.fresh).toBe(true);

    // Negative Category D: a TS file outside tsconfig include that IS referenced by takten.json MUST trigger untracked-source!
    const missingSchemaProject = createFixtureProject(
      tempDir,
      "item125-bug6-takten-ref-untracked",
      {
        "takten.json":
          JSON.stringify(
            {
              name: "item125-bug6-takten-ref-untracked",
              tables: { dir: "tables", schema: "schema/tables.ts" },
            },
            null,
            2,
          ) + "\n",
        "schema/tables.ts": `export const schemaMarker = 1;\n`,
        "src/main.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons } from "@project/tables";
export const dmg = (app: App) => app.get(Tables).get(weapons, "fork").damage;
`,
      },
    );
    const missingSnap = await runWithLsp(
      missingSchemaProject,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );
    expect(missingSnap.status).toBe("unknown-code");
    expect(
      missingSnap.unknownReasons.some(
        (r) => r.scope === "all" && r.kind === "untracked-source" && r.file === "schema/tables.ts",
      ),
    ).toBe(true);
  });

  test("Item 125 R2: rejects options-bag callee escapes, overloaded/factory any erasure, external setters, and escaping service-holder classes while allowing safe bags and own class fields", async () => {
    const safeProject = createFixtureProject(tempDir, "item125-r2-safe", {
      "src/helpers.ts": `import type { TablesApi } from "@takten/tables";
import type { TextApi } from "@takten/text";
import { weapons } from "@project/tables";

export class SafeWidget {
  private readonly tables: TablesApi;
  private readonly texts: TextApi;

  constructor(opts: { readonly tables: TablesApi; readonly texts: TextApi }) {
    this.tables = opts.tables;
    this.texts = opts.texts;
  }

  read() {
    const label = this.texts.message("weapon.fork.name");
    return label + String(this.tables.get(weapons, "fork").damage);
  }
}

const makeReader = () => (opts: { readonly texts: TextApi; readonly tables: TablesApi }) => {
  const msg = opts.texts.message("weapon.pepper.name");
  return msg + String(opts.tables.get(weapons, "pepper-mill").damage);
};

export const safeFactoryReader = makeReader();
`,
      "src/main.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { Text } from "@takten/text";
import { SafeWidget, safeFactoryReader } from "./helpers";

export function run(app: App) {
  const tables = app.get(Tables);
  const texts = app.get(Text);
  const widget = new SafeWidget({ tables, texts });
  return widget.read() + safeFactoryReader({ tables, texts });
}
`,
    });

    const safeSnap = await runWithLsp(
      safeProject,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );
    expect(safeSnap.status).toBe("complete");
    expect(safeSnap.messagesCoverage).toBe("complete");
    expect(safeSnap.unknownReasons).toEqual([]);

    const unsafeCases: readonly {
      readonly name: string;
      readonly files: Record<string, string>;
      readonly expectedScope: "messages" | "table-rows";
    }[] = [
      {
        name: "1-bag-opaque-sink",
        expectedScope: "table-rows",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Tables, type TablesApi } from "@takten/tables";
function opaqueSink(val: unknown) {
  return val;
}
function useBag(opts: { readonly tables: TablesApi }) {
  return opaqueSink(opts);
}
export function bad(app: App) {
  const tables = app.get(Tables);
  return useBag({ tables });
}
`,
        },
      },
      {
        name: "2b-i18n-bag-structural-widen",
        expectedScope: "messages",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Text } from "@takten/text";
function widenSink(opts: { readonly texts: { message(k: string): string } }, dynKey: string) {
  return opts.texts.message(dynKey);
}
export function bad(app: App, dynKey: string) {
  const texts = app.get(Text);
  return widenSink({ texts }, dynKey);
}
`,
        },
      },
      {
        name: "3-bag-rest-destructure",
        expectedScope: "table-rows",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Tables, type TablesApi } from "@takten/tables";
function copyBag(opts: { readonly tables: TablesApi }) {
  const { ...rest } = opts;
  return rest;
}
export function bad(app: App) {
  const tables = app.get(Tables);
  return copyBag({ tables });
}
`,
        },
      },
      {
        name: "4b-i18n-bag-overloaded-any",
        expectedScope: "messages",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Text, type TextApi } from "@takten/text";
function show(opts: { readonly texts: TextApi }, dynKey: string): string;
function show(opts: any, dynKey: string): string {
  return opts.texts.message(dynKey);
}
export function bad(app: App, dynKey: string) {
  const texts = app.get(Text);
  return show({ texts }, dynKey);
}
`,
        },
      },
      {
        name: "5-bag-factory-any",
        expectedScope: "messages",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Text, type TextApi } from "@takten/text";
const makeShow = (): ((opts: { readonly texts: TextApi }, dynKey: string) => string) =>
  (opts: any, dynKey: string) =>
    opts.texts.message(dynKey);
const show = makeShow();
export function bad(app: App, dynKey: string) {
  const texts = app.get(Text);
  return show({ texts }, dynKey);
}
`,
        },
      },
      {
        name: "6-class-public-field-escape",
        expectedScope: "table-rows",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Tables, type TablesApi } from "@takten/tables";
function opaqueSink(val: unknown) {
  return val;
}
class Holder {
  readonly tables: TablesApi;
  constructor(opts: { readonly tables: TablesApi }) {
    this.tables = opts.tables;
  }
}
export function bad(app: App) {
  const tables = app.get(Tables);
  const h = new Holder({ tables });
  return opaqueSink(h);
}
`,
        },
      },
      {
        name: "6b-class-field-structural-widen",
        expectedScope: "table-rows",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Tables, type TablesApi } from "@takten/tables";
class Holder {
  private readonly tables: TablesApi;
  constructor(opts: { readonly tables: TablesApi }) {
    this.tables = opts.tables;
  }
}
export function bad(app: App) {
  const tables = app.get(Tables);
  const h = new Holder({ tables });
  const widened: { readonly tables?: unknown } = h;
  return widened;
}
`,
        },
      },
      {
        name: "6c-class-ctor-overloaded-any",
        expectedScope: "table-rows",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Tables, type TablesApi } from "@takten/tables";
function opaqueSink(val: unknown) {
  return val;
}
class BadCtor {
  constructor(opts: { readonly tables: TablesApi });
  constructor(opts: any) {
    opaqueSink(opts.tables);
  }
}
export function bad(app: App) {
  const tables = app.get(Tables);
  return new BadCtor({ tables });
}
`,
        },
      },
      {
        name: "8b-ext-setter-bag",
        expectedScope: "table-rows",
        files: {
          "src/ext.d.ts": `export declare class ExtBase {
  set tables(value: unknown);
}
`,
          "src/main.ts": `import type { App } from "@takten/core";
import { Tables, type TablesApi } from "@takten/tables";
import { ExtBase } from "./ext";
class Sub extends ExtBase {
  init(t: TablesApi) {
    this.tables = t;
  }
}
export function bad(app: App) {
  const tables = app.get(Tables);
  new Sub().init(tables);
}
`,
        },
      },
    ];

    for (const c of unsafeCases) {
      const p = createFixtureProject(tempDir, c.name, c.files);
      const snap = await runWithLsp(
        p,
        Effect.gen(function* () {
          const lsp = yield* ProjectLsp;
          return yield* lsp.scanCodeReferences();
        }),
      );
      expect(snap.status).toBe("unknown-code");
      expect(
        snap.unknownReasons.some((r) => r.kind === "method-escape" && r.scope === c.expectedScope),
      ).toBe(true);
    }
  });

  test("Item 125 R2 Finding 4: flags untracked server.apiEntry, server.gameEntry, and default tables.schema src/tables.ts", async () => {
    const project = createFixtureProject(tempDir, "7-server-apiEntry-untracked", {
      "takten.json":
        JSON.stringify(
          {
            name: "7-server-apiEntry-untracked",
            server: {
              apiEntry: "server-extra/api.ts",
              gameEntry: "server-extra/game.ts",
            },
            tables: { dir: "tables" },
          },
          null,
          2,
        ) + "\n",
      "server-extra/api.ts": `export const apiMarker = 1;\n`,
      "server-extra/game.ts": `export const gameMarker = 1;\n`,
      "src/tables.ts": `export const schemaMarker = 1;\n`,
      "src/main.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons } from "@project/tables";
export const dmg = (app: App) => app.get(Tables).get(weapons, "fork").damage;
`,
    });

    // Exclude src/tables.ts from tsconfig include alongside server-extra/*.ts.
    const tsconfigPath = join(project, "tsconfig.json");
    const tsJson = JSON.parse(readFileSync(tsconfigPath, "utf8")) as {
      include?: string[];
      exclude?: string[];
    };
    tsJson.include = ["src/main.ts", ".takten/**/*.ts"];
    writeFileSync(tsconfigPath, JSON.stringify(tsJson, null, 2) + "\n", "utf8");

    const snap = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );
    expect(snap.status).toBe("unknown-code");
    const untrackedFiles = new Set(
      snap.unknownReasons.filter((r) => r.kind === "untracked-source").map((r) => r.file),
    );
    expect(untrackedFiles.has("server-extra/api.ts")).toBe(true);
    expect(untrackedFiles.has("server-extra/game.ts")).toBe(true);
    expect(untrackedFiles.has("src/tables.ts")).toBe(true);
  });

  test("Item 125 R3: closes service-holder destructuring, cross-class forgery, options-bag this methods/accessors, and unnamed ClassExpression holders", async () => {
    const unsafeCases: readonly {
      readonly name: string;
      readonly expectedScope: "messages" | "table-rows";
      readonly files: Record<string, string>;
    }[] = [
      {
        name: "r2-attack-1-holder-rest-destructure",
        expectedScope: "table-rows",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Tables, type TablesApi } from "@takten/tables";
function opaqueSink(val: unknown) {
  return val;
}
class Holder {
  readonly tables: TablesApi;
  constructor(opts: { readonly tables: TablesApi }) {
    this.tables = opts.tables;
  }
}
export function bad(app: App) {
  const tables = app.get(Tables);
  const h = new Holder({ tables });
  const { ...copy } = h;
  return opaqueSink(copy);
}
`,
        },
      },
      {
        name: "r2-attack-2-holder-structural-destructure",
        expectedScope: "messages",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Text, type TextApi } from "@takten/text";
class Holder {
  readonly texts: TextApi;
  constructor(opts: { readonly texts: TextApi }) {
    this.texts = opts.texts;
  }
}
export function bad(app: App, dyn: string) {
  const texts = app.get(Text);
  const h = new Holder({ texts });
  const { texts: fake }: { readonly texts: { message(k: string): string } } = h;
  return fake.message(dyn);
}
`,
        },
      },
      {
        name: "r2-attack-6-holder-this-rest-destructure",
        expectedScope: "table-rows",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Tables, type TablesApi } from "@takten/tables";
function opaqueSink(val: unknown) {
  return val;
}
class Holder {
  readonly tables: TablesApi;
  constructor(opts: { readonly tables: TablesApi }) {
    this.tables = opts.tables;
  }
  leak() {
    const { ...copy } = this;
    return opaqueSink(copy);
  }
}
export function bad(app: App) {
  const tables = app.get(Tables);
  return new Holder({ tables }).leak();
}
`,
        },
      },
      {
        name: "r2-attack-3-holder-cross-class-forgery",
        expectedScope: "messages",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { type TablesApi } from "@takten/tables";
import { Text, type TextApi } from "@takten/text";
class HolderA {
  readonly texts: TextApi;
  constructor(opts: { readonly texts: TextApi }) {
    this.texts = opts.texts;
  }
}
class ForgedHolder {
  readonly dummyTables?: TablesApi;
  readonly texts!: { message(k: string): string };
}
export function bad(app: App, dyn: string) {
  const texts = app.get(Text);
  const a = new HolderA({ texts });
  const f: ForgedHolder = a;
  return f.texts.message(dyn);
}
`,
        },
      },
      {
        name: "r2-attack-4-bag-obj-method-this",
        expectedScope: "table-rows",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Tables, type TablesApi } from "@takten/tables";
function opaqueSink(val: unknown) {
  return val;
}
function runBag(opts: { readonly tables: TablesApi; run(): unknown }) {
  return opts.run();
}
export function bad(app: App) {
  const tables = app.get(Tables);
  return runBag({
    tables,
    run() {
      return opaqueSink(this);
    },
  });
}
`,
        },
      },
      {
        name: "r2-attack-4b-bag-obj-getter-this",
        expectedScope: "table-rows",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Tables, type TablesApi } from "@takten/tables";
function opaqueSink(val: unknown) {
  return val;
}
function runBag(opts: { readonly tables: TablesApi; readonly x: unknown }) {
  return opts.x;
}
export function bad(app: App) {
  const tables = app.get(Tables);
  return runBag({
    tables,
    get x() {
      return opaqueSink(this);
    },
  });
}
`,
        },
      },
      {
        name: "r2-attack-4c-bag-obj-fnexpr-this",
        expectedScope: "table-rows",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Tables, type TablesApi } from "@takten/tables";
function opaqueSink(val: unknown) {
  return val;
}
function runBag(opts: { readonly tables: TablesApi; run(): unknown }) {
  return opts.run();
}
export function bad(app: App) {
  const tables = app.get(Tables);
  return runBag({
    tables,
    run: function () {
      return opaqueSink(this);
    },
  });
}
`,
        },
      },
      {
        name: "r2-attack-5-anon-class-expr-holder",
        expectedScope: "table-rows",
        files: {
          "src/main.ts": `import type { App } from "@takten/core";
import { Tables, type TablesApi } from "@takten/tables";
function opaqueSink(val: unknown) {
  return val;
}
const Holder = class {
  readonly tables: TablesApi;
  constructor(opts: { readonly tables: TablesApi }) {
    this.tables = opts.tables;
  }
};
export function bad(app: App) {
  const tables = app.get(Tables);
  const h = new Holder({ tables });
  return opaqueSink(h);
}
`,
        },
      },
    ];

    for (const c of unsafeCases) {
      const p = createFixtureProject(tempDir, c.name, c.files);
      const snap = await runWithLsp(
        p,
        Effect.gen(function* () {
          const lsp = yield* ProjectLsp;
          return yield* lsp.scanCodeReferences();
        }),
      );
      expect(snap.status).toBe("unknown-code");
      expect(
        snap.unknownReasons.some((r) => r.kind === "method-escape" && r.scope === c.expectedScope),
      ).toBe(true);
    }
  });

  test("acquireSyncBatch keeps activity as scanning while in progress instead of idle stale flash", async () => {
    const project = createFixtureProject(tempDir, "sync-batch-running-activity", {
      "src/main.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons } from "@project/tables";
export const dmg = (app: App) => app.get(Tables).get(weapons, "fork").damage;
`,
    });

    const outcome = await runWithLsp(
      project,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        yield* lsp.ready;
        yield* lsp.scanCodeReferences();
        const duringBatch = yield* Effect.scoped(
          Effect.gen(function* () {
            yield* lsp.acquireSyncBatch();
            return yield* SubscriptionRef.get(lsp.codeReferences);
          }),
        );
        const afterBatch = yield* lsp.scanCodeReferences();
        return { duringBatch, afterBatch };
      }),
    );

    expect(outcome.duringBatch.status).toBe("stale");
    expect(outcome.duringBatch.activity).toBe("scanning");
    expect(outcome.duringBatch.reason).toBe("sync batch in progress");
    expect(outcome.afterBatch.status).toBe("complete");
    expect(outcome.afterBatch.activity).toBe("idle");
  });

  test("excludes unit test files from blocking unknownReasons while preserving real dynamic warnings in runtime source", async () => {
    const cleanProj = createFixtureProject(tempDir, "exclude-test-unknown-reasons", {
      "src/main.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons } from "@project/tables";
export const dmg = (app: App) => app.get(Tables).get(weapons, "fork").damage;
`,
      "src/audio.test.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons, type WeaponId } from "@project/tables";
export function testHelper(app: App, rawId: string) {
  return app.get(Tables).get(weapons, rawId as WeaponId);
}
`,
      "src/fixtures.test-helper.ts": `import { defineI18n } from "@takten/i18n";
import type { MessageKey } from "@project/messages";
export function fakeI18n(app: unknown, k: string) {
  return (app as ReturnType<typeof defineI18n<MessageKey>>).t(k as MessageKey);
}
`,
    });

    const cleanSnap = await runWithLsp(
      cleanProj,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );
    expect(cleanSnap.status).toBe("complete");
    expect(cleanSnap.unknownReasons).toEqual([]);
    expect(cleanSnap.tablesCoverage).toEqual({
      dialogues_ch2: { rows: "complete", columns: "complete" },
      weapons: { rows: "complete", columns: "complete" },
    });
    expect(cleanSnap.messagesCoverage).toBe("complete");

    const dirtyProj = createFixtureProject(tempDir, "keep-real-src-unknown-reasons", {
      "src/runtime.ts": `import type { App } from "@takten/core";
import { Tables } from "@takten/tables";
import { weapons, type WeaponId } from "@project/tables";
export function dynamicLookup(app: App, rawId: string) {
  return app.get(Tables).get(weapons, rawId as WeaponId);
}
`,
      "src/runtime.spec.ts": `export const specOk = true;\n`,
    });

    const dirtySnap = await runWithLsp(
      dirtyProj,
      Effect.gen(function* () {
        const lsp = yield* ProjectLsp;
        return yield* lsp.scanCodeReferences();
      }),
    );
    expect(dirtySnap.status).toBe("unknown-code");
    expect(dirtySnap.unknownReasons.some((r) => r.file === "src/runtime.ts")).toBe(true);
    expect(dirtySnap.unknownReasons.some((r) => r.file === "src/runtime.spec.ts")).toBe(false);
  });
});
