import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assetsPlugin } from "@takten/assets";
import type { DataRoot } from "@takten/commands";
import { buildApp, createApp } from "@takten/core";
import { Platform, type PlatformApi } from "@takten/platform";
import { ComponentRegistry } from "@takten/scene";
import { findSession } from "@takten/session";
import {
  defineMainCompositeTable,
  defineMainConstantsTable,
  defineMainGroupedTable,
  defineMainTable,
  defineSubpackageGroupedTable,
  readInt,
  readString,
  restoreMainTableRows,
  Tables,
  tablesPlugin,
} from "@takten/tables";
import { TableValidationError } from "@takten/tables/schema";
import type { TsCodeRefSnapshot } from "@takten/tools-host/lsp";
import { Effect } from "effect";

import { ContentStateSync } from "./client/codeChannel";
import { computeCrossFileDiagnostics } from "./client/contentDiagnostics";
import { buildLiveMainTableState, freezeRunDataSnapshot } from "./client/contentSnapshot";
import { computeContentReferencesState, deriveContentDataKinds } from "./client/contentState";
import { withEditorDataFiles } from "./client/platform";
import {
  collectDataRepairState,
  computeProjectContentState,
  isDataRepairStartupError,
  problemsFromDataError,
  saveDataRepairFiles,
} from "./contentRoutes";

import { codeWsProtocols } from "./authGuard";
import type {
  ContentMeta,
  DataRepairSaveResponse,
  DataRepairState,
  EditorContentSnapshot,
  EditorContentStateResponse,
} from "./contentTypes";
import { mountLspRoutes, lspWsProtocols, type LspController, type LspMessage } from "./lspRoutes";
import type { CodeMessage } from "./page";
import { openEditor } from "./run";
import { createEditorTestHost } from "./testing";

setDefaultTimeout(60_000);

let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "takten-editor-content-sync-"));
});
afterAll(() => rm(root, { recursive: true, force: true }));

async function waitUntil(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await Bun.sleep(20);
  }
}

function makeProjectFiles(options: {
  readonly weaponsCsv: string;
  readonly zhJson?: string;
  readonly enJson?: string;
  readonly bindWeaponsToNames?: boolean;
}) {
  const zhJson =
    options.zhJson ??
    JSON.stringify(
      {
        "weapon.pepper.name": "研磨胡椒器",
        "weapon.fork.name": "餐叉",
        "hud.eggs": "{count, plural, =0 {没有蛋} other {# 颗蛋}}",
      },
      null,
      2,
    ) + "\n";
  const enJson =
    options.enJson ??
    JSON.stringify(
      {
        "weapon.pepper.name": "Pepper Mill",
        "weapon.fork.name": "Fork",
      },
      null,
      2,
    ) + "\n";
  const authoring = options.bindWeaponsToNames
    ? `import { ComponentRegistry } from "@takten/scene";
import { defineComponent, u8 } from "@takten/ecs";
import { WEAPONS_IDS } from "@project/tables";
const Loadout = defineComponent("Loadout", { weapon: u8(0) });
export const registry = new ComponentRegistry({
  names: { weapons: WEAPONS_IDS },
}).register(Loadout, { fields: { weapon: { names: "weapons" } } });
`
    : `import { ComponentRegistry } from "@takten/scene";
export const registry = new ComponentRegistry({ names: { layer: ["world"] } });
`;
  return {
    "takten.json": JSON.stringify(
      {
        name: "content-sync-demo",
        tables: { dir: "tables", schema: "src/tables.ts" },
        i18n: { dir: "locales", source: "zh-CN", locales: ["en"] },
        subpackages: {
          "ch2-data": { tables: ["loot"], locales: ["en"] },
        },
      },
      null,
      2,
    ),
    "tsconfig.json": JSON.stringify(
      {
        extends: "./.takten/tsconfig.json",
      },
      null,
      2,
    ),
    "src/tables.ts": `import { col, defineDatabase, defineTable } from "@takten/tables/schema";
const weapons = defineTable("weapons", {
  columns: {
    id: col.id(),
    name_key: col.message(),
    damage: col.int({ min: 1 }),
    tiers: col.list(col.int({ min: 0 }), { optional: true }),
    flags: col.list(col.bool(), { optional: true }),
    note: col.devNote(),
  },
});
const loot = defineTable("loot", {
  columns: {
    id: col.id(),
    weapon: col.ref(() => weapons),
  },
});
export const db = defineDatabase({ dir: "tables", tables: { weapons, loot } });
`,
    "src/authoring.ts": authoring,
    "src/main.ts": `import { createApp } from "@takten/core";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options) => Effect.succeed(createApp(options));
`,
    "scenes/main.scene": `{"entities":{}}`,
    "tables/weapons.csv": options.weaponsCsv,
    "tables/loot.csv": `id,weapon\ndrop_a,fork\n`,
    "locales/zh-CN.messages": zhJson,
    "locales/en.messages": enJson,
  };
}

test("pure cell value and display text edits hot-refresh atomically without reload, while row reorder reloads even without @project/tables import", async () => {
  const dir = join(root, "bridge-contract-reload");
  await Bun.write(join(dir, "assets/note.txt"), "one");
  const files = makeProjectFiles({
    weaponsCsv: `id,name_key,damage,tiers,flags,note\npepper-mill,weapon.pepper.name,24,1|2,true|false,rapid\nfork,weapon.fork.name,38,,,melee\n`,
    bindWeaponsToNames: false,
  });
  for (const [path, text] of Object.entries(files)) await Bun.write(join(dir, path), text);

  const env = await createEditorTestHost(dir);
  const { url: editorUrl, token, stop } = await openEditor(env.host, 0);
  const url = new URL(editorUrl);
  const headers = { Authorization: `Bearer ${token}` };

  const messages: CodeMessage[] = [];
  const ws = new WebSocket(`${url.origin.replace("http", "ws")}/_editor/code`, {
    protocols: [...codeWsProtocols(token)],
    headers: { origin: url.origin },
  } as never);
  ws.onmessage = ({ data }) => {
    messages.push(JSON.parse(data as string) as CodeMessage);
  };

  try {
    // Verify atomic `/api/content/state` + list `TableColumnMeta.item` + `/api/content/references` + `/api/repair/state`
    const state1 = (await (
      await fetch(`${url.origin}/api/content/state`, { headers })
    ).json()) as EditorContentStateResponse;
    expect(state1.version).toBeGreaterThanOrEqual(1);
    const meta: ContentMeta = state1.meta;
    expect(
      meta.tables.map((t) => ({
        name: t.name,
        subpackage: t.subpackage,
        bound: t.boundToNameList,
      })),
    ).toEqual([
      { name: "weapons", subpackage: null, bound: false },
      { name: "loot", subpackage: "ch2-data", bound: false },
    ]);
    const tiersCol = meta.tables[0]?.columns.find((c) => c.name === "tiers");
    const flagsCol = meta.tables[0]?.columns.find((c) => c.name === "flags");
    expect(tiersCol?.item).toEqual({ kind: "int", min: 0 });
    expect(flagsCol?.item).toEqual({ kind: "bool" });
    expect(meta.i18n?.source).toBe("zh-CN");
    expect(meta.i18n?.locales).toEqual(["en"]);

    const snap1: EditorContentSnapshot = state1.snapshot;
    expect(snap1.bridgeContractHash.length).toBeGreaterThan(0);
    const snap1Weapons = restoreMainTableRows(
      meta.tables.find((t) => t.name === "weapons")!.mode!,
      snap1.mainTables["weapons"]!,
    );
    expect(snap1Weapons.find((r) => r["id"] === "pepper-mill")?.["damage"]).toBe(24);
    expect(snap1.subpackages["@table/loot.json"]).toBe("ch2-data");
    expect(snap1.subpackages["@locale/en.json"]).toBe("ch2-data");

    const repairState = (await (
      await fetch(`${url.origin}/api/repair/state`, { headers })
    ).json()) as DataRepairState;
    expect(repairState.active).toBe(false);

    const refs = (await (
      await fetch(`${url.origin}/api/content/references`, { headers })
    ).json()) as TsCodeRefSnapshot;
    expect(["complete", "stale", "unavailable", "unknown-code"]).toContain(refs.status);

    await waitUntil(() => messages.length > 0);
    messages.length = 0;

    // 1. Pure numeric cell + display text edit -> MUST hot-refresh (`contentUpdated` + `clearError`) with ZERO `"reload"`!
    await Bun.write(
      join(dir, "tables/weapons.csv"),
      `id,name_key,damage,tiers,flags,note\npepper-mill,weapon.pepper.name,36,1|2,true|false,rapid\nfork,weapon.fork.name,38,,,melee\n`,
    );
    await Bun.write(
      join(dir, "locales/zh-CN.messages"),
      JSON.stringify(
        {
          "weapon.pepper.name": "研磨胡椒器",
          "weapon.fork.name": "银餐叉",
          "hud.eggs": "{count, plural, =0 {没有蛋} other {# 颗蛋}}",
        },
        null,
        2,
      ) + "\n",
    );

    await waitUntil(() =>
      messages.some((m) => typeof m === "object" && "contentUpdated" in m && m.clearError === true),
    );
    await Bun.sleep(150);
    expect(messages.includes("reload")).toBe(false);

    const state2 = (await (
      await fetch(`${url.origin}/api/content/state`, { headers })
    ).json()) as EditorContentStateResponse;
    expect(state2.version).toBeGreaterThan(state1.version);
    expect(state2.snapshot.bridgeContractHash).toBe(snap1.bridgeContractHash);
    const snap2Weapons = restoreMainTableRows(
      state2.meta.tables.find((t) => t.name === "weapons")!.mode!,
      state2.snapshot.mainTables["weapons"]!,
    );
    expect(snap2Weapons.find((r) => r["id"] === "pepper-mill")?.["damage"]).toBe(36);
    expect(state2.snapshot.runtimeMessages["zh-CN"]?.["weapon.fork.name"]).toBe("银餐叉");

    // 2. Reordering rows changes ordered `WEAPONS_IDS` -> `bridgeContractHash` changes -> MUST send `"reload"`
    //    even though `main.ts`/`authoring.ts` do not import `@project/tables`!
    messages.length = 0;
    await Bun.write(
      join(dir, "tables/weapons.csv"),
      `id,name_key,damage,tiers,flags,note\nfork,weapon.fork.name,38,,,melee\npepper-mill,weapon.pepper.name,36,1|2,true|false,rapid\n`,
    );
    await waitUntil(() => messages.includes("reload"));
    const state3 = (await (
      await fetch(`${url.origin}/api/content/state`, { headers })
    ).json()) as EditorContentStateResponse;
    expect(state3.version).toBeGreaterThan(state2.version);
    expect(state3.snapshot.bridgeContractHash).not.toBe(snap1.bridgeContractHash);
    // 3. Independent `src/main.ts` edit (not imported by `src/authoring.ts`) while session holds an unsaved edit
    //    MUST pause with `{ error: null }` instead of sending `"reload"`, then reload once saved!
    const { client, close: closeSession } = await env.openSession();
    try {
      await client.run("data.set", {
        file: "tables/weapons.csv",
        path: ["fork", "damage"],
        value: 44,
      });
      const play = async (source: "disk" | "session") => {
        const response = await fetch(`${url.origin}/api/content/play`, {
          method: "POST",
          headers: { ...headers, Origin: url.origin, "Content-Type": "application/json" },
          body: JSON.stringify({ source }),
        });
        if (!response.ok) throw new Error(await response.text());
        return (await response.json()) as {
          revision: string;
          snapshot: EditorContentSnapshot;
          assets: { path: string; version: string }[];
        };
      };
      const accepted = await play("session");
      const saved = await play("disk");
      expect(accepted.revision).toBe((await client.request({ type: "snapshot" })).revision);
      expect(
        accepted.snapshot.runtimeTables["weapons"]?.find((row) => row["id"] === "fork")?.["damage"],
      ).toBe(44);
      expect(
        saved.snapshot.runtimeTables["weapons"]?.find((row) => row["id"] === "fork")?.["damage"],
      ).toBe(38);
      const version = accepted.assets.find(({ path }) => path === "note.txt")!.version;
      const asset = new URL("/assets/note.txt", url);
      asset.searchParams.set("snapshot", version);
      expect(await (await fetch(asset)).text()).toBe("one");
      await Bun.write(join(dir, "assets/note.txt"), "two");
      expect((await fetch(asset)).status).toBe(409);
      expect(await (await fetch(new URL(asset.pathname, url))).text()).toBe("two");
      messages.length = 0;
      await Bun.write(
        join(dir, "src/main.ts"),
        `import { createApp } from "@takten/core";\nimport { Effect } from "effect";\nexport const versionTag = 2;\nexport const inputs = [];\nexport const configure = (options) => Effect.succeed(createApp(options));\n`,
      );
      await waitUntil(() =>
        messages.some((m) => typeof m === "object" && "error" in m && m.error === null),
      );
      await Bun.sleep(150);
      expect(messages.includes("reload")).toBe(false);

      // Saving unsaved session edits releases the deferred reload immediately!
      messages.length = 0;
      const review = await client.request({ type: "list" });
      await client.request({
        type: "save",
        files: ["tables/weapons.csv"],
        expectedRevision: review.revision,
      });
      await waitUntil(() => messages.includes("reload"));
    } finally {
      closeSession();
    }
  } finally {
    ws.close();
    await stop?.();
    await env.dispose();
  }
});

test("cold start with broken CSV or empty ComponentRegistry names enters isolated authenticated data-repair mode, guards concurrent/stale saves with 409, and recovers cleanly", async () => {
  // Case A: Broken CSV cell (invalid integer)
  const brokenDir = join(root, "repair-broken-csv");
  const initialBrokenCsv = `id,name_key,damage,tiers,flags,note\npepper-mill,weapon.pepper.name,NOT_A_NUM,,,rapid\nfork,weapon.fork.name,38,,,melee\n`;
  const brokenFiles = makeProjectFiles({
    weaponsCsv: initialBrokenCsv,
  });
  for (const [path, text] of Object.entries(brokenFiles)) {
    await Bun.write(join(brokenDir, path), text);
  }

  const envA = await createEditorTestHost(brokenDir);
  const editorA = await openEditor(envA.host, 0);
  const urlA = new URL(editorA.url);
  const tokenA = editorA.token;
  const headersA = {
    Authorization: `Bearer ${tokenA}`,
    "Content-Type": "application/json",
    Origin: urlA.origin,
  };

  try {
    // Standalone data-repair does NOT start EditSession and NEVER leaks CSV/JSON contents into public `/code/*` or HTML.
    expect(await findSession(brokenDir)).toBeNull();
    const repairRes = await fetch(urlA.origin);
    expect(repairRes.status).toBe(200);
    expect(repairRes.headers.get("content-security-policy")).toContain("img-src 'self' data:");
    const repairHtml = await repairRes.text();
    expect(repairHtml).toContain("<title>content-sync-demo — Data Repair Mode</title>");
    expect(repairHtml).toContain('role="status">Loading data repair…');
    expect((await fetch(`${urlA.origin}/_editor/loading.js`)).status).toBe(200);
    expect(repairHtml).toContain('<link rel="icon" href="data:image/svg+xml,');
    expect(repairHtml).not.toContain('href="data:,"');
    expect(repairHtml).not.toContain("NOT_A_NUM");
    expect(repairHtml).not.toContain("研磨胡椒器");
    const [, repairScriptPath] = /src="(\/code\/[^"]+)"/.exec(repairHtml) ?? [];
    expect(repairScriptPath).toBeDefined();
    const repairJs = await (await fetch(`${urlA.origin}${repairScriptPath}`)).text();
    expect(repairJs).toContain("/api/repair/save");
    expect(repairJs).not.toContain("NOT_A_NUM");
    expect(repairJs).not.toContain("研磨胡椒器");

    // Unauthenticated API access & unauthenticated `/_editor/code` MUST be rejected.
    expect((await fetch(`${urlA.origin}/api/repair/state`)).status).toBe(403);
    expect(
      (
        await fetch(`${urlA.origin}/api/repair/save`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: urlA.origin },
          body: JSON.stringify({ files: [] }),
        })
      ).status,
    ).toBe(403);
    expect((await fetch(`${urlA.origin}/_editor/code`, { headers: headersA })).status).toBe(404);

    // Authenticated `GET /api/repair/state` reads fresh from disk including `version`.
    const state1 = (await (
      await fetch(`${urlA.origin}/api/repair/state`, { headers: headersA })
    ).json()) as DataRepairState;
    expect(state1.active).toBe(true);
    const weaponsEntry1 = state1.files.find((f) => f.path === "tables/weapons.csv");
    expect(weaponsEntry1?.kind).toBe("table");
    expect(weaponsEntry1?.text).toBe(initialBrokenCsv);
    expect(weaponsEntry1?.version.length).toBeGreaterThan(0);

    // External disk edit is reflected immediately on the next `GET /api/repair/state`,
    // and saving with the stale `expectedText` returns HTTP 409 without clobbering disk!
    const externalBrokenCsv = `id,name_key,damage,tiers,flags,note\npepper-mill,weapon.pepper.name,STILL_BAD,,,external\nfork,weapon.fork.name,38,,,melee\n`;
    await Bun.write(join(brokenDir, "tables/weapons.csv"), externalBrokenCsv);
    const state2 = (await (
      await fetch(`${urlA.origin}/api/repair/state`, { headers: headersA })
    ).json()) as DataRepairState;
    const weaponsEntry2 = state2.files.find((f) => f.path === "tables/weapons.csv");
    expect(weaponsEntry2?.text).toBe(externalBrokenCsv);
    expect(weaponsEntry2?.version).not.toBe(weaponsEntry1?.version);

    const staleSaveRes = await fetch(`${urlA.origin}/api/repair/save`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        files: [
          {
            path: "tables/weapons.csv",
            text: `id,name_key,damage,tiers,flags,note\npepper-mill,weapon.pepper.name,24,,,rapid\n`,
            expectedText: initialBrokenCsv,
          },
        ],
      }),
    });
    expect(staleSaveRes.status).toBe(409);
    const staleBody = (await staleSaveRes.json()) as DataRepairSaveResponse;
    expect(staleBody.conflict).toBe(true);
    expect(staleBody.recovered).toBe(false);
    expect(await Bun.file(join(brokenDir, "tables/weapons.csv")).text()).toBe(externalBrokenCsv);

    // Reject path traversal / unmanaged paths
    const badPathRes = await fetch(`${urlA.origin}/api/repair/save`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        files: [{ path: "../outside.csv", text: "bad", expectedText: "" }],
      }),
    });
    expect(badPathRes.status).toBe(400);

    // Save fixed CSV with matching `expectedText` -> awaits full workbench startup before returning `redirectUrl`
    // and closes the old isolated repair port.
    const fixedCsv = `id,name_key,damage,tiers,flags,note\npepper-mill,weapon.pepper.name,24,,,rapid\nfork,weapon.fork.name,38,,,melee\n`;
    const [saveRes, concurrentRes] = await Promise.all([
      fetch(`${urlA.origin}/api/repair/save`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({
          files: [{ path: "tables/weapons.csv", text: fixedCsv, expectedText: externalBrokenCsv }],
        }),
      }),
      fetch(`${urlA.origin}/api/repair/save`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({
          files: [{ path: "tables/weapons.csv", text: fixedCsv, expectedText: externalBrokenCsv }],
        }),
      }),
    ]);
    const statuses = [saveRes.status, concurrentRes.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);
    const winnerRes = saveRes.status === 200 ? saveRes : concurrentRes;
    const loserRes = saveRes.status === 200 ? concurrentRes : saveRes;
    const loserBody = (await loserRes.json()) as DataRepairSaveResponse;
    expect(loserBody.recovered).toBe(false);
    expect(loserBody.busy === true || loserBody.alreadyRecovered === true).toBe(true);
    const saveBody = (await winnerRes.json()) as DataRepairSaveResponse;
    expect(saveBody.recovered).toBe(true);
    expect(saveBody.state.active).toBe(false);
    expect(saveBody.redirectUrl).toBeDefined();

    // Another open repair tab polling `GET /api/repair/state` right after recovery MUST receive
    // `{ active: false, alreadyRecovered: true, redirectUrl }` so it preserves local drafts and offers redirect.
    const postRecoverStateRes = await fetch(`${urlA.origin}/api/repair/state`, {
      headers: headersA,
    });
    expect(postRecoverStateRes.status).toBe(200);
    const postRecoverState = (await postRecoverStateRes.json()) as DataRepairState;
    expect(postRecoverState.active).toBe(false);
    expect(postRecoverState.alreadyRecovered).toBe(true);
    expect(postRecoverState.redirectUrl).toBe(saveBody.redirectUrl);
    expect(postRecoverState.files).toEqual([]);

    // Full workbench is ALREADY serving HTTP 200 immediately when `POST /api/repair/save` resolves!
    const nextUrl = new URL(saveBody.redirectUrl!);
    const nextToken = nextUrl.hash.slice(1);
    const workbenchHtml = await fetch(nextUrl.origin);
    expect(workbenchHtml.status).toBe(200);
    const stateRes = (await (
      await fetch(`${nextUrl.origin}/api/content/state`, {
        headers: { Authorization: `Bearer ${nextToken}` },
      })
    ).json()) as EditorContentStateResponse;
    expect(stateRes.meta.tables.map((t) => t.name)).toEqual(["weapons", "loot"]);
    expect(await findSession(brokenDir)).not.toBeNull();

    // Old isolated repair server stops cleanly after delivering the response.
    let repairClosed = false;
    await waitUntil(() => {
      void fetch(`${urlA.origin}/api/repair/state`, { headers: headersA }).catch(() => {
        repairClosed = true;
      });
      return repairClosed;
    }, 5000);
    expect(repairClosed).toBe(true);
  } finally {
    await editorA.stop?.();
    await envA.dispose();
  }

  // Case B: Valid empty CSV table bound to ComponentRegistry `names` -> `loadAuthoring` throws -> enters data-repair
  const emptyDir = join(root, "repair-empty-names");
  const emptyWeaponsCsv = `id,name_key,damage,tiers,flags,note\n`;
  const emptyFiles = makeProjectFiles({
    weaponsCsv: emptyWeaponsCsv,
    bindWeaponsToNames: true,
  });
  for (const [path, text] of Object.entries(emptyFiles)) {
    await Bun.write(join(emptyDir, path), text);
  }
  await Bun.write(join(emptyDir, "tables/loot.csv"), `id,weapon\n`);

  const envB = await createEditorTestHost(emptyDir);
  const editorB = await openEditor(envB.host, 0);
  const urlB = new URL(editorB.url);
  const tokenB = editorB.token;
  const headersB = {
    Authorization: `Bearer ${tokenB}`,
    "Content-Type": "application/json",
    Origin: urlB.origin,
  };
  try {
    const state = (await (
      await fetch(`${urlB.origin}/api/repair/state`, { headers: headersB })
    ).json()) as DataRepairState;
    expect(state.active).toBe(true);
    expect(state.reason).toContain("has no name with that index");

    const recoverRes = await fetch(`${urlB.origin}/api/repair/save`, {
      method: "POST",
      headers: headersB,
      body: JSON.stringify({
        files: [
          {
            path: "tables/weapons.csv",
            text: `id,name_key,damage,tiers,flags,note\nfork,weapon.fork.name,38,,,melee\n`,
            expectedText: emptyWeaponsCsv,
          },
        ],
      }),
    });
    expect(recoverRes.status).toBe(200);
    const recoveredBody = (await recoverRes.json()) as DataRepairSaveResponse;
    expect(recoveredBody.recovered).toBe(true);
    expect(recoveredBody.state.active).toBe(false);
    expect(recoveredBody.redirectUrl).toBeDefined();
  } finally {
    await editorB.stop?.();
    await envB.dispose();
  }

  // Case C (#1 & #2): Fixing CSV when `src/main.ts` has a build error MUST NOT commit recovery,
  // MUST roll back the incomplete workbench (no leaked session), keep repair server active,
  // and distinguish missing file (`expectedText: null`) from empty file (`""`).
  const badEntryDir = join(root, "repair-bad-main-entry");
  const badEntryFiles = makeProjectFiles({
    weaponsCsv: `id,name_key,damage,tiers,flags,note\npepper-mill,weapon.pepper.name,NOT_NUM,,,rapid\n`,
  });
  for (const [path, text] of Object.entries(badEntryFiles)) {
    if (path === "tables/weapons.csv") continue; // leave missing on disk to test `text: null`!
    await Bun.write(join(badEntryDir, path), text);
  }
  await Bun.write(join(badEntryDir, "src/main.ts"), "export const broken = (((\n");

  const envC = await createEditorTestHost(badEntryDir);
  const editorC = await openEditor(envC.host, 0);
  const urlC = new URL(editorC.url);
  const tokenC = editorC.token;
  const headersC = {
    Authorization: `Bearer ${tokenC}`,
    "Content-Type": "application/json",
    Origin: urlC.origin,
  };
  try {
    const stateMissing = (await (
      await fetch(`${urlC.origin}/api/repair/state`, { headers: headersC })
    ).json()) as DataRepairState;
    const missingEntry = stateMissing.files.find((f) => f.path === "tables/weapons.csv");
    expect(missingEntry?.text).toBeNull();

    // Passing `expectedText: ""` for a missing file (`null`) MUST be rejected with 409 conflict.
    const emptyBaselineRes = await fetch(`${urlC.origin}/api/repair/save`, {
      method: "POST",
      headers: headersC,
      body: JSON.stringify({
        files: [
          {
            path: "tables/weapons.csv",
            text: `id,name_key,damage,tiers,flags,note\nfork,weapon.fork.name,38,,,melee\n`,
            expectedText: "",
          },
        ],
      }),
    });
    expect(emptyBaselineRes.status).toBe(409);

    // Passing `expectedText: null` writes the file, but broken `src/main.ts` fails initial build ->
    // MUST return 500 `recovered: false, saved: true` with refreshed disk `state`, leave NO active session,
    // and keep repair server alive so fixing `src/main.ts` and retrying on the SAME port recovers cleanly!
    const validCsv = `id,name_key,damage,tiers,flags,note\nfork,weapon.fork.name,38,,,melee\n`;
    const failedRecoverRes = await fetch(`${urlC.origin}/api/repair/save`, {
      method: "POST",
      headers: headersC,
      body: JSON.stringify({
        files: [
          {
            path: "tables/weapons.csv",
            text: validCsv,
            expectedText: null,
          },
        ],
      }),
    });
    expect(failedRecoverRes.status).toBe(500);
    const failedBody = (await failedRecoverRes.json()) as DataRepairSaveResponse;
    expect(failedBody.recovered).toBe(false);
    expect(failedBody.saved).toBe(true);
    expect(failedBody.redirectUrl).toBeUndefined();
    expect(failedBody.state.files.find((f) => f.path === "tables/weapons.csv")?.text).toBe(
      validCsv,
    );
    expect(await findSession(badEntryDir)).toBeNull();

    // Repair server MUST still answer `GET /api/repair/state` after the failed recovery!
    const stillActive = await fetch(`${urlC.origin}/api/repair/state`, { headers: headersC });
    expect(stillActive.status).toBe(200);
    expect(((await stillActive.json()) as DataRepairState).active).toBe(true);

    // Now fix `src/main.ts` and retry recovery on the SAME repair port (verifying zero duplicate `/_session/alive` route error!):
    await Bun.write(
      join(badEntryDir, "src/main.ts"),
      `import { createApp } from "@takten/core";\nimport { Effect } from "effect";\nexport const inputs = [];\nexport const configure = (options) => Effect.succeed(createApp(options));\n`,
    );
    const retryRecoverRes = await fetch(`${urlC.origin}/api/repair/save`, {
      method: "POST",
      headers: headersC,
      body: JSON.stringify({
        files: [
          {
            path: "tables/weapons.csv",
            text: validCsv,
            expectedText: validCsv,
          },
        ],
      }),
    });
    expect(retryRecoverRes.status).toBe(200);
    const retryBody = (await retryRecoverRes.json()) as DataRepairSaveResponse;
    expect(retryBody.recovered).toBe(true);
    expect(retryBody.redirectUrl).toBeDefined();
    const recoveredWorkbenchRes = await fetch(new URL(retryBody.redirectUrl!).origin);
    expect(recoveredWorkbenchRes.status).toBe(200);
    expect(await recoveredWorkbenchRes.text()).toContain("data-build-id=");
  } finally {
    await editorC.stop?.();
    await envC.dispose();
  }
  expect(await findSession(badEntryDir)).toBeNull();

  // Case E (#2): Initial 500 `failurePage` (valid CSV/authoring, broken `src/main.ts`) MUST broadcast
  // `"reload"` when the first successful workbench build lands so `failurePage` recovers automatically!
  const failPageDir = join(root, "initial-failure-page-reload");
  const failPageFiles = makeProjectFiles({
    weaponsCsv: `id,name_key,damage,tiers,flags,note\nfork,weapon.fork.name,38,,,melee\n`,
  });
  for (const [path, text] of Object.entries(failPageFiles)) {
    await Bun.write(join(failPageDir, path), text);
  }
  await Bun.write(join(failPageDir, "src/main.ts"), "export const broken = (((\n");
  const envE = await createEditorTestHost(failPageDir);
  const editorE = await openEditor(envE.host, 0);
  const urlE = new URL(editorE.url);
  const wsE = new WebSocket(`${urlE.origin.replace("http", "ws")}/_editor/code`, {
    protocols: [...codeWsProtocols(editorE.token)],
    headers: { origin: urlE.origin },
  } as never);
  const messagesE: CodeMessage[] = [];
  wsE.onmessage = ({ data }) => {
    messagesE.push(JSON.parse(data as string) as CodeMessage);
  };
  try {
    expect((await fetch(urlE.origin)).status).toBe(500);
    await Bun.write(
      join(failPageDir, "src/main.ts"),
      `import { createApp } from "@takten/core";\nimport { Effect } from "effect";\nexport const inputs = [];\nexport const configure = (options) => Effect.succeed(createApp(options));\n`,
    );
    await waitUntil(() => messagesE.includes("reload"));
    const recoveredRes = await fetch(urlE.origin);
    expect(recoveredRes.status).toBe(200);
    expect(await recoveredRes.text()).toContain("data-build-id=");
  } finally {
    wsE.close();
    await editorE.stop?.();
    await envE.dispose();
  }

  // Case D (#3): Calling `stop()` while recovery is in flight MUST drain cleanly and leave zero leaked session.
  const raceDir = join(root, "repair-stop-during-recovery");
  const raceBrokenCsv = `id,name_key,damage,tiers,flags,note\nfork,weapon.fork.name,BAD,,,melee\n`;
  const raceFiles = makeProjectFiles({ weaponsCsv: raceBrokenCsv });
  for (const [path, text] of Object.entries(raceFiles)) {
    await Bun.write(join(raceDir, path), text);
  }
  const envD = await createEditorTestHost(raceDir);
  const editorD = await openEditor(envD.host, 0);
  const urlD = new URL(editorD.url);
  const tokenD = editorD.token;
  const inFlight = fetch(`${urlD.origin}/api/repair/save`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${tokenD}`,
      "Content-Type": "application/json",
      Origin: urlD.origin,
    },
    body: JSON.stringify({
      files: [
        {
          path: "tables/weapons.csv",
          text: `id,name_key,damage,tiers,flags,note\nfork,weapon.fork.name,38,,,melee\n`,
          expectedText: raceBrokenCsv,
        },
      ],
    }),
  }).catch(() => null);
  await Bun.sleep(10);
  await editorD.stop?.();
  await envD.dispose();
  await inFlight;
  expect(await findSession(raceDir)).toBeNull();
});

test("lspRoutes exposes awaitable notify, scoped acquireSyncBatch/withSyncBatch, and clears unavailable after LSP restart", async () => {
  const dir = join(root, "lsp-routes-refs");
  const files = makeProjectFiles({
    weaponsCsv: `id,name_key,damage,tiers,flags,note\npepper-mill,weapon.pepper.name,24,,,rapid\nfork,weapon.fork.name,38,,,melee\n`,
  });
  for (const [path, text] of Object.entries(files)) await Bun.write(join(dir, path), text);

  const env = await createEditorTestHost(dir);
  await Effect.runPromise((await env.build()).ensureTypes());

  const token = "lsp-refs-token";
  const server = await env.listen(0, "localhost");
  const origin = new URL(server.url).origin;
  let controller: LspController | null = null;
  await env.mount(
    mountLspRoutes({
      token,
      origin,
      onReady: (ctrl) => {
        controller = ctrl;
      },
    }),
  );

  let latestRef: TsCodeRefSnapshot | undefined;
  const ws = new WebSocket(`${origin.replace("http", "ws")}/_editor/lsp`, {
    protocols: [...lspWsProtocols(token)],
    headers: { origin },
  } as never);
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data as string) as LspMessage;
    if (msg.codeReferences) latestRef = msg.codeReferences;
  };

  try {
    expect(controller).not.toBeNull();
    await waitUntil(() => latestRef !== undefined && latestRef.status === "complete", 15_000);

    // Scoped acquireSyncBatch marks coverage stale immediately and idempotent release restores complete
    const release = await controller!.acquireSyncBatch();
    expect(controller!.getCodeReferences().status).toBe("stale");
    await release();
    await release(); // idempotent
    await waitUntil(() => controller!.getCodeReferences().status === "complete", 15_000);

    // A failing notify (path escaping project root) MUST explicitly mark coverage "unavailable"
    await controller!.notify([{ file: "../outside.ts", kind: "changed" }]);
    expect(controller!.getCodeReferences().status).toBe("unavailable");

    const httpRes = await fetch(`${origin}/api/content/references`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(httpRes.status).toBe(200);
    const httpBody = (await httpRes.json()) as TsCodeRefSnapshot;
    expect(httpBody.status).toBe("unavailable");

    // A subsequent valid notify clears the non-sticky failure latch and recovers back to "complete"
    await controller!.notify([{ file: "src/main.ts", kind: "changed" }]);
    await waitUntil(() => controller!.getCodeReferences().status === "complete", 15_000);
    expect(controller!.getCodeReferences().status).toBe("complete");
  } finally {
    ws.close();
    await env.dispose();
  }
});

test('prototype-shadowing table name "constructor" and custom id "__proto__" survive CSV -> contentRoutes -> JSON -> ContentStateSync -> EditView & PlayRun Tables intact', async () => {
  const dir = join(root, "proto-row-id");
  const files: Record<string, string> = {
    "takten.json": JSON.stringify({
      name: "proto-row-id",
      tables: { dir: "tables", schema: "src/tables.ts" },
    }),
    "src/tables.ts": `
import { col, defineDatabase, defineTable } from "@takten/tables/schema";
const constructorTable = defineTable("constructor", {
  columns: {
    id: col.id({ pattern: /^.+$/ }),
    power: col.int({ min: 0 }),
  },
});
export const db = defineDatabase({ dir: "tables", tables: { constructor: constructorTable } });
`,
    "tables/constructor.csv": "id,power\n__proto__,99\nsword,12\n",
    "src/main.ts": `import { createApp } from "@takten/core";\nimport { Effect } from "effect";\nexport const inputs = [];\nexport const configure = (options) => Effect.succeed(createApp(options));\n`,
    "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\nexport const kinds = [];\n`,
  };
  for (const [path, text] of Object.entries(files)) {
    await Bun.write(join(dir, path), text);
  }

  const env = await createEditorTestHost(dir);
  const computed = await computeProjectContentState(await env.currentProject());
  await env.dispose();
  expect(computed.meta.tables).toHaveLength(1);
  expect(computed.meta.tables[0]?.name).toBe("constructor");
  expect(computed.meta.tables[0]?.subpackage).toBeNull();
  expect(Object.hasOwn(computed.snapshot.mainTables, "constructor")).toBe(true);
  const ConstructorTable = defineMainTable<
    "__proto__" | "sword",
    { readonly id: "__proto__" | "sword"; readonly power: number }
  >({
    name: "constructor",
    schemaHash: "proto-h1",
    ids: ["__proto__", "sword"] as const,
  });
  expect(
    restoreMainTableRows(ConstructorTable, computed.snapshot.mainTables["constructor"]!),
  ).toEqual([
    { id: "__proto__", power: 99 },
    { id: "sword", power: 12 },
  ]);

  // Round-trip through JSON transport + Effect Schema decode (`ContentStateSync`).
  const wirePayload = JSON.parse(
    JSON.stringify({
      buildId: "proto-build-1",
      version: 1,
      meta: computed.meta,
      snapshot: computed.snapshot,
    }),
  ) as unknown;
  const syncErrors: unknown[] = [];
  const sync = new ContentStateSync(
    async () => wirePayload,
    (err) => syncErrors.push(err),
    { buildId: "proto-build-1" },
  );
  await sync.refresh();
  expect(syncErrors).toEqual([]);
  const verified = sync.requireContent();
  expect(Object.hasOwn(verified.snapshot.mainTables, "constructor")).toBe(true);
  expect(
    restoreMainTableRows(ConstructorTable, verified.snapshot.mainTables["constructor"]!),
  ).toEqual([
    { id: "__proto__", power: 99 },
    { id: "sword", power: 12 },
  ]);

  // Build both a live EditView state (with a live edit to `"__proto__"`) and a frozen PlayRun snapshot.
  const liveRoot: Record<string, unknown> = {};
  Object.defineProperty(liveRoot, "__proto__", {
    value: { $row: 1, power: 150 },
    enumerable: true,
    writable: true,
    configurable: true,
  });
  liveRoot["sword"] = { $row: 2, power: 12 };
  const liveData = new Map<string, DataRoot>([["tables/constructor.csv", liveRoot as DataRoot]]);
  const liveState = buildLiveMainTableState(
    verified.snapshot.mainTables,
    verified.meta,
    liveData,
    verified.snapshot.runtimeTables,
  );
  const frozen = freezeRunDataSnapshot(verified.snapshot);

  expect(Object.hasOwn(liveState.mainTables, "constructor")).toBe(true);
  expect(liveState.mainOrder["constructor"]).toEqual(["__proto__", "sword"]);
  expect(Object.hasOwn(frozen.mainTables, "constructor")).toBe(true);
  expect(restoreMainTableRows(ConstructorTable, frozen.mainTables["constructor"]!)).toEqual([
    { id: "__proto__", power: 99 },
    { id: "sword", power: 12 },
  ]);

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const editApp = yield* buildApp(
          createApp()
            .use(assetsPlugin)
            .use(
              tablesPlugin({
                mainData: () => liveState.mainTables,
                mainOrder: () => liveState.mainOrder,
                liveEdit: true,
              }),
            ),
        );
        const playApp = yield* buildApp(
          createApp()
            .use(assetsPlugin)
            .use(tablesPlugin({ mainData: frozen.mainTables })),
        );

        expect(editApp.get(Tables).ids(ConstructorTable)).toEqual(["__proto__", "sword"]);
        expect(editApp.get(Tables).get(ConstructorTable, "__proto__")).toEqual({
          id: "__proto__",
          power: 150,
        });
        expect(editApp.get(Tables).byId(ConstructorTable)["__proto__"]).toEqual({
          id: "__proto__",
          power: 150,
        });

        expect(playApp.get(Tables).ids(ConstructorTable)).toEqual(["__proto__", "sword"]);
        expect(playApp.get(Tables).get(ConstructorTable, "__proto__")).toEqual({
          id: "__proto__",
          power: 99,
        });
        expect(playApp.get(Tables).byId(ConstructorTable)["__proto__"]).toEqual({
          id: "__proto__",
          power: 99,
        });
      }),
    ),
  );
});

test("contentRoutes wires integer keys ([10, 2] CSV order), composite keys, ordered groupBy child rows, typed constants, and onlyFor metadata end-to-end across JSON wire, ContentStateSync, EditView live edits, and PlayRun", async () => {
  const dir = join(root, "p0-tables-modes");
  const files: Record<string, string> = {
    "takten.json": JSON.stringify(
      {
        name: "p0-tables-modes",
        tables: { dir: "tables", schema: "src/tables.ts" },
        subpackages: {
          "ch2-data": { tables: ["ch2_spawns"], locales: [] },
        },
      },
      null,
      2,
    ),
    "src/tables.ts": `
import { col, defineConstantsTable, defineDatabase, defineTable } from "@takten/tables/schema";

const bosses = defineTable("bosses", {
  columns: { id: col.id() },
});

const floors = defineTable("floors", {
  key: "depth",
  columns: {
    depth: col.int({ min: 1 }),
    boss: col.ref(() => bosses),
    reward_tier: col.int({
      min: 1,
      optional: true,
      onlyFor: { column: "boss", values: ["plume-shade"], required: true },
    }),
    note: col.devNote(),
  },
});

const heroTraits = defineTable("hero_traits", {
  key: ["hero_id", "trait", "rank"],
  columns: {
    hero_id: col.id(),
    trait: col.string(),
    rank: col.int({ min: 1 }),
    floor_req: col.ref(() => floors),
    bonus: col.num({ min: 0 }),
  },
});

const bossMoves = defineTable("boss_moves", {
  groupBy: ["boss", "phase"],
  columns: {
    boss: col.ref(() => bosses),
    phase: col.int({ min: 0 }),
    kind: col.enum(["chase", "slam", "burst"] as const),
    note: col.devNote(),
  },
});

const constants = defineConstantsTable("constants", {
  keyColumn: "key",
  units: {
    ratio: col.num({ min: 0, max: 1 }),
    count: col.int({ min: 1 }),
  },
  entries: {
    drop_chance: "ratio",
    max_waves: "count",
  },
  devNoteColumn: "note",
});

const ch2Spawns = defineTable("ch2_spawns", {
  groupBy: "floor",
  columns: {
    floor: col.ref(() => floors),
    enemy: col.string(),
  },
});

export const db = defineDatabase({
  dir: "tables",
  tables: { bosses, floors, heroTraits, bossMoves, constants, ch2Spawns },
});
`,
    "tables/bosses.csv": "id\nplume-shade\nbone-crown\n",
    "tables/floors.csv":
      "depth,boss,reward_tier,note\n10,plume-shade,3,late\n2,bone-crown,,early\n",
    "tables/hero_traits.csv":
      "hero_id,trait,rank,floor_req,bonus\nclassic,stubborn,1,2,0.05\nclassic,stubborn,2,10,0.12\n",
    "tables/boss_moves.csv":
      "boss,phase,kind,note\nplume-shade,1,burst,late\nbone-crown,0,slam,opener\nbone-crown,0,chase,followup\n",
    "tables/constants.csv":
      "key,value,unit,note\ndrop_chance,0.45,ratio,loot\nmax_waves,4,count,cap\n",
    "tables/ch2_spawns.csv": "floor,enemy\n10,shade\n2,imp\n",
    "src/main.ts": `import { createApp } from "@takten/core";\nimport { Effect } from "effect";\nexport const inputs = [];\nexport const configure = (options) => Effect.succeed(createApp(options));\n`,
    "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\nexport const kinds = [];\n`,
  };
  for (const [path, text] of Object.entries(files)) {
    await Bun.write(join(dir, path), text);
  }

  const env = await createEditorTestHost(dir);
  const computed = await computeProjectContentState(await env.currentProject());
  await env.dispose();

  expect(computed.referenceScanContext.tables?.["floors"]?.rowIds).toEqual(["10", "2"]);
  expect(computed.referenceScanContext.tables?.["hero_traits"]?.rowIds).toEqual([
    "classic|stubborn|1",
    "classic|stubborn|2",
  ]);
  expect(computed.referenceScanContext.tables?.["boss_moves"]?.rowIds).toEqual([]);
  expect(computed.referenceScanContext.tables?.["constants"]?.rowIds).toEqual([
    "drop_chance",
    "max_waves",
  ]);
  expect(computed.referenceScanContext.tables?.["ch2_spawns"]?.rowIds).toEqual([]);

  const floorsMeta = computed.meta.tables.find((t) => t.name === "floors")!;
  expect(floorsMeta.mode).toEqual({ kind: "key", column: "depth", keyType: "int" });
  expect(floorsMeta.columns.find((c) => c.name === "reward_tier")?.onlyFor).toEqual({
    column: "boss",
    values: ["plume-shade"],
    required: true,
  });
  expect(computed.meta.tables.find((t) => t.name === "hero_traits")?.mode).toEqual({
    kind: "compositeKey",
    columns: ["hero_id", "trait", "rank"],
    keyTypes: ["string", "string", "int"],
  });
  expect(computed.meta.tables.find((t) => t.name === "boss_moves")?.mode).toEqual({
    kind: "groupBy",
    columns: ["boss", "phase"],
    groupTypes: ["string", "int"],
  });
  expect(computed.meta.tables.find((t) => t.name === "constants")?.mode).toEqual({
    kind: "constants",
    keyColumn: "key",
    valueColumn: "value",
  });

  // Round-trip through JSON transport + `ContentStateSync` + `freezeRunDataSnapshot` (`structuredClone`).
  const wirePayload = JSON.parse(
    JSON.stringify({
      buildId: "p0-build-1",
      version: 1,
      meta: computed.meta,
      snapshot: computed.snapshot,
    }),
  ) as unknown;
  const syncErrors: unknown[] = [];
  const sync = new ContentStateSync(
    async () => wirePayload,
    (err) => syncErrors.push(err),
    { buildId: "p0-build-1" },
  );
  await sync.refresh();
  expect(syncErrors).toEqual([]);
  const verified = sync.requireContent();
  const frozen = freezeRunDataSnapshot(verified.snapshot);

  let liveState = buildLiveMainTableState(
    verified.snapshot.mainTables,
    verified.meta,
    new Map(),
    verified.snapshot.runtimeTables,
  );
  expect(liveState.mainOrder["floors"]).toEqual(["10", "2"]);

  const Floors = defineMainTable<
    10 | 2,
    { readonly depth: 10 | 2; readonly boss: string; readonly reward_tier?: number }
  >({
    name: "floors",
    keyColumn: "depth",
    keyType: "int",
    schemaHash: "fh",
    ids: [10, 2] as const,
  });
  const HeroTraits = defineMainCompositeTable<
    readonly ["classic", "stubborn", 1] | readonly ["classic", "stubborn", 2],
    {
      readonly hero_id: "classic";
      readonly trait: "stubborn";
      readonly rank: number;
      readonly floor_req: number;
      readonly bonus: number;
    }
  >({
    name: "hero_traits",
    keyColumns: ["hero_id", "trait", "rank"],
    keyTypes: ["string", "string", "int"],
    schemaHash: "hth",
    keys: [
      ["classic", "stubborn", 1],
      ["classic", "stubborn", 2],
    ] as const,
  });
  const BossMoves = defineMainGroupedTable<
    readonly [string, number],
    { readonly boss: string; readonly phase: number; readonly kind: "chase" | "slam" | "burst" }
  >({
    name: "boss_moves",
    groupColumns: ["boss", "phase"],
    groupTypes: ["string", "int"],
    schemaHash: "bmh",
    rowCount: 3,
  });
  const GameConstants = defineMainConstantsTable<
    { readonly drop_chance: number; readonly max_waves: number },
    { readonly key: "drop_chance" | "max_waves"; readonly value: number; readonly unit: string }
  >({
    name: "constants",
    keyColumn: "key",
    valueColumn: "value",
    schemaHash: "ch",
    ids: ["drop_chance", "max_waves"] as const,
    readRow: (r) => {
      r.only("key", "value", "unit");
      const key = r.at("key").oneOf(["drop_chance", "max_waves"] as const);
      const unit =
        key === "drop_chance"
          ? r.at("unit").oneOf(["ratio"] as const)
          : r.at("unit").oneOf(["count"] as const);
      const value = key === "drop_chance" ? r.at("value").number(0, 1) : r.at("value").integer(1);
      return { key, value, unit };
    },
    readValues: (r) => {
      r.only("drop_chance", "max_waves");
      return {
        drop_chance: r.at("drop_chance").number(0, 1),
        max_waves: r.at("max_waves").integer(1),
      };
    },
  });
  const ch2Payload = JSON.parse(frozen.dataFiles["@table/ch2_spawns.json"]!) as {
    readonly schemaHash: string;
  };
  const Ch2Spawns = defineSubpackageGroupedTable<
    number,
    { readonly floor: number; readonly enemy: string }
  >({
    name: "ch2_spawns",
    groupColumns: ["floor"],
    groupTypes: ["int"],
    path: "@table/ch2_spawns.json",
    subpackage: "ch2-data",
    schemaHash: ch2Payload.schemaHash,
    rowCount: 2,
    readRow: (r) => {
      r.only("floor", "enemy");
      return {
        floor: readInt(r.at("floor"), 1),
        enemy: readString(r.at("enemy")),
      };
    },
  });

  const basePlatform: PlatformApi = {
    fetchText: (p: string) => Effect.fail(new Error(`unexpected ${p}`) as never),
    fetchBytes: (p: string) => Effect.fail(new Error(`unexpected ${p}`) as never),
    loadImage: (p: string) => Effect.fail(new Error(`unexpected ${p}`) as never),
    loadFont: (p: string) => Effect.fail(new Error(`unexpected ${p}`) as never),
    loadWasm: (p: string) => Effect.fail(new Error(`unexpected ${p}`) as never),
    loadSubpackage: () => Effect.void,
    createAudioStream: () => ({}) as never,
    lifecycle: { onMemoryPressure: () => () => {}, onVisibilityChange: () => () => {} },
    connection: { online: true, onChange: () => () => {} },
    languages: ["zh-CN"],
  } as unknown as PlatformApi;
  const playPlatform = withEditorDataFiles(basePlatform, [], [], {
    subpackages: frozen.subpackages,
    dataFiles: frozen.dataFiles,
  });

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const playApp = yield* buildApp(
          createApp()
            .use(assetsPlugin)
            .use(tablesPlugin({ mainData: frozen.mainTables })),
        ).pipe(Effect.provideService(Platform, playPlatform));
        const editApp = yield* buildApp(
          createApp()
            .use(assetsPlugin)
            .use(
              tablesPlugin({
                mainData: () => liveState.mainTables,
                mainOrder: () => liveState.mainOrder,
                liveEdit: true,
              }),
            ),
        );

        for (const api of [playApp.get(Tables), editApp.get(Tables)]) {
          expect(api.ids(Floors)).toEqual([10, 2]);
          expect(api.get(Floors, 10)).toEqual({
            depth: 10,
            boss: "plume-shade",
            reward_tier: 3,
          });
          expect(api.get(HeroTraits, "classic", "stubborn", 2)).toEqual({
            hero_id: "classic",
            trait: "stubborn",
            rank: 2,
            floor_req: 10,
            bonus: 0.12,
          });
          expect(api.prefix(HeroTraits, "classic")).toHaveLength(2);
          expect(api.byGroup(BossMoves, "bone-crown", 0).map((m) => m.kind)).toEqual([
            "slam",
            "chase",
          ]);
          expect(api.constants(GameConstants)).toEqual({
            drop_chance: 0.45,
            max_waves: 4,
          });
        }

        const loadedCh2 = yield* playApp.get(Tables).load(Ch2Spawns);
        expect(loadedCh2.byGroup(10)).toEqual([{ floor: 10, enemy: "shade" }]);

        // Live EditView session edits update all 4 main table modes (stripping `$row`/`devNote` without bogus `id`),
        // while PlayRun remains isolated on its frozen snapshot.
        const liveData = new Map<string, DataRoot>([
          [
            "tables/floors.csv",
            {
              "2": { $row: 0, depth: 2, boss: "bone-crown", note: "moved-first" },
              "10": {
                $row: 1,
                depth: 10,
                boss: "plume-shade",
                reward_tier: 5,
                note: "moved-second",
              },
            },
          ],
          [
            "tables/hero_traits.csv",
            {
              "classic|stubborn|1": {
                $row: 0,
                hero_id: "classic",
                trait: "stubborn",
                rank: 1,
                floor_req: 2,
                bonus: 0.25,
              },
            },
          ],
          [
            "tables/boss_moves.csv",
            {
              "0": { $row: 0, boss: "bone-crown", phase: 0, kind: "chase", note: "reordered-1" },
              "1": { $row: 1, boss: "bone-crown", phase: 0, kind: "slam", note: "reordered-2" },
            },
          ],
          [
            "tables/constants.csv",
            {
              drop_chance: {
                $row: 0,
                key: "drop_chance",
                value: 0.75,
                unit: "ratio",
                note: "live",
              },
              max_waves: { $row: 1, key: "max_waves", value: 6, unit: "count", note: "live" },
            },
          ],
        ]);
        liveState = buildLiveMainTableState(
          verified.snapshot.mainTables,
          verified.meta,
          liveData,
          verified.snapshot.runtimeTables,
        );

        expect(editApp.get(Tables).ids(Floors)).toEqual([2, 10]);
        expect(editApp.get(Tables).get(Floors, 10).reward_tier).toBe(5);
        expect(editApp.get(Tables).get(HeroTraits, "classic", "stubborn", 1).bonus).toBe(0.25);
        expect(
          editApp
            .get(Tables)
            .byGroup(BossMoves, "bone-crown", 0)
            .map((m) => m.kind),
        ).toEqual(["chase", "slam"]);
        expect(editApp.get(Tables).constants(GameConstants)).toEqual({
          drop_chance: 0.75,
          max_waves: 6,
        });

        // PlayRun remains untouched.
        expect(playApp.get(Tables).ids(Floors)).toEqual([10, 2]);
        expect(
          playApp
            .get(Tables)
            .byGroup(BossMoves, "bone-crown", 0)
            .map((m) => m.kind),
        ).toEqual(["slam", "chase"]);
        expect(playApp.get(Tables).constants(GameConstants).drop_chance).toBe(0.45);
      }),
    ),
  );

  // Client-derived DataKinds & cross-file diagnostics handle `groupBy` (empty definedTargets) and integer `col.ref`.
  const clientKinds = deriveContentDataKinds(verified.meta);
  const movesKind = clientKinds.find((k) => k.matches?.("tables/boss_moves.csv"))!;
  const sessionData = new Map<string, DataRoot>([
    [
      "tables/floors.csv",
      {
        "10": { $row: 0, depth: 10, boss: "plume-shade", reward_tier: 3 },
        "2": { $row: 1, depth: 2, boss: "bone-crown" },
      },
    ],
    [
      "tables/bosses.csv",
      {
        "plume-shade": { $row: 0, id: "plume-shade" },
        "bone-crown": { $row: 1, id: "bone-crown" },
      },
    ],
    [
      "tables/hero_traits.csv",
      {
        "classic|stubborn|2": {
          $row: 0,
          hero_id: "classic",
          trait: "stubborn",
          rank: 2,
          floor_req: 10,
          bonus: 0.12,
        },
        "classic|stubborn|3": {
          $row: 1,
          hero_id: "classic",
          trait: "stubborn",
          rank: 3,
          floor_req: 999,
          bonus: 0.2,
        },
      },
    ],
    [
      "tables/boss_moves.csv",
      {
        "0": { $row: 0, boss: "bone-crown", phase: 0, kind: "slam" },
      },
    ],
  ]);
  expect(
    movesKind.definedTargets!(sessionData.get("tables/boss_moves.csv")!, "tables/boss_moves.csv"),
  ).toEqual([]);

  const refState = computeContentReferencesState({
    documents: new Map(),
    data: sessionData,
    registry: new ComponentRegistry(),
    dataKinds: clientKinds,
    snapshot: null,
  });
  expect(
    refState.get({ kind: "table", table: "floors", key: "10" }).dataRefs.map((r) => r.file),
  ).toEqual(["tables/hero_traits.csv"]);

  const crossDiags = computeCrossFileDiagnostics({
    documents: new Map(),
    data: sessionData,
    registry: new ComponentRegistry(),
    meta: verified.meta,
  });
  expect(crossDiags).toEqual([
    expect.objectContaining({
      file: "tables/hero_traits.csv",
      path: "/classic|stubborn|3/floor_req",
      message: 'unknown reference "999" in table "floors"',
    }),
  ]);
});

test("database.check cross-table invariants, TableValidationError structured diagnostics, and duplicate-path atomic save guard work across cold-start repair and live workbench", async () => {
  const dir = join(root, "db-check-repair-and-live");
  const initialCyclicCsv = "id,rank,requires\na,1,b@1\nb,1,a@1\n";
  const files: Record<string, string> = {
    "takten.json": JSON.stringify(
      {
        name: "db-check-demo",
        tables: { dir: "tables", schema: "src/tables.ts" },
      },
      null,
      2,
    ),
    "src/tables.ts": `
import { col, defineDatabase, defineTable } from "@takten/tables/schema";

const metaNodes = defineTable("meta_nodes", {
  key: ["id", "rank"],
  columns: {
    id: col.id(),
    rank: col.int({ min: 1 }),
    requires: col.list(col.string()),
  },
});

export const db = defineDatabase({
  dir: "tables",
  tables: { metaNodes },
  check(views, ctx) {
    const state = new Map<string, "visiting" | "done">();
    const visit = (id: string, rank: number): void => {
      const k = id + "@" + rank;
      if (state.get(k) === "done") return;
      if (state.get(k) === "visiting") {
        ctx.error(metaNodes, views.metaNodes.get(id, rank), "requires", "DAG cycle: " + k);
        return;
      }
      state.set(k, "visiting");
      const node = views.metaNodes.tryGet(id, rank);
      for (const req of node?.requires ?? []) {
        const [rId, rRank] = req.split("@");
        if (rId && rRank && views.metaNodes.has(rId, Number(rRank))) {
          visit(rId, Number(rRank));
        } else {
          ctx.error(metaNodes, node, "requires", "unknown prereq: " + req);
        }
      }
      state.set(k, "done");
    };
    for (const n of views.metaNodes.rows) visit(n.id, n.rank);
  },
});
`,
    "tables/meta_nodes.csv": initialCyclicCsv,
    "src/main.ts": `import { createApp } from "@takten/core";\nimport { Effect } from "effect";\nexport const inputs = [];\nexport const configure = (options) => Effect.succeed(createApp(options));\n`,
    "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\nexport const kinds = [];\n`,
    "scenes/main.scene": `{"entities":{}}`,
  };
  for (const [path, text] of Object.entries(files)) {
    await Bun.write(join(dir, path), text);
  }

  const env = await createEditorTestHost(dir);
  const project = await env.currentProject();

  // Direct `TableValidationError` preserves structured table/file/line/column/row/rowId/columnName across
  // `isDataRepairStartupError`, `collectDataRepairState`, and `problemsFromDataError`.
  const directTableErr = new TableValidationError([
    {
      table: "meta_nodes",
      file: "tables/meta_nodes.csv",
      path: "a|1.requires",
      line: 2,
      columnOffset: 5,
      row: 0,
      rowId: "a|1",
      column: "requires",
      message: "DAG cycle: a@1",
    },
  ]);
  expect(isDataRepairStartupError(project, directTableErr)).toBe(true);
  const directRepairState = await collectDataRepairState(project, "table invalid", directTableErr);
  expect(directRepairState.files.find((f) => f.path === "tables/meta_nodes.csv")?.error).toContain(
    "DAG cycle: a@1",
  );
  expect(problemsFromDataError(directTableErr)).toEqual([
    expect.objectContaining({
      severity: "error",
      code: "tables",
      table: "meta_nodes",
      file: "tables/meta_nodes.csv",
      line: 2,
      column: 5,
      row: 0,
      rowId: "a|1",
      entity: "a|1",
      columnName: "requires",
      path: "a|1.requires",
    }),
  ]);

  // `saveDataRepairFiles` rejects duplicate paths up front without writing partial changes to disk.
  await expect(
    saveDataRepairFiles(
      project,
      [
        {
          path: "tables/meta_nodes.csv",
          text: "id,rank,requires\na,1,\n",
          expectedText: initialCyclicCsv,
        },
        {
          path: "tables/meta_nodes.csv",
          text: "id,rank,requires\na,2,\n",
          expectedText: initialCyclicCsv,
        },
      ],
      "cycle",
    ),
  ).rejects.toThrow(/duplicate path/i);
  expect(await Bun.file(join(dir, "tables/meta_nodes.csv")).text()).toBe(initialCyclicCsv);

  // Cold-start with `db.check` DAG cycle enters isolated `data-repair`, surfaces file error, and recovers cleanly.
  const editor = await openEditor(env.host, 0);
  const repairUrl = new URL(editor.url);
  const repairHeaders = {
    Authorization: `Bearer ${editor.token}`,
    "Content-Type": "application/json",
    Origin: repairUrl.origin,
  };
  try {
    const repairState = (await (
      await fetch(`${repairUrl.origin}/api/repair/state`, { headers: repairHeaders })
    ).json()) as DataRepairState;
    expect(repairState.active).toBe(true);
    expect(repairState.files.find((f) => f.path === "tables/meta_nodes.csv")?.error).toContain(
      "DAG cycle: a@1",
    );

    const fixedDagCsv = "id,rank,requires\na,1,\na,2,a@1\nb,1,a@2\n";
    const saveRes = await fetch(`${repairUrl.origin}/api/repair/save`, {
      method: "POST",
      headers: repairHeaders,
      body: JSON.stringify({
        files: [
          {
            path: "tables/meta_nodes.csv",
            text: fixedDagCsv,
            expectedText: initialCyclicCsv,
          },
        ],
      }),
    });
    expect(saveRes.status).toBe(200);
    const saveBody = (await saveRes.json()) as DataRepairSaveResponse;
    expect(saveBody.recovered).toBe(true);

    // Connect to the recovered live workbench and verify external `db.check` regression surfaces structured `refused` problem without crashing!
    const liveUrl = new URL(saveBody.redirectUrl!);
    const liveToken = liveUrl.hash.slice(1);
    const liveMessages: CodeMessage[] = [];
    const ws = new WebSocket(`${liveUrl.origin.replace("http", "ws")}/_editor/code`, {
      protocols: [...codeWsProtocols(liveToken)],
      headers: { origin: liveUrl.origin },
    } as never);
    ws.onmessage = ({ data }) => {
      liveMessages.push(JSON.parse(data as string) as CodeMessage);
    };
    try {
      await waitUntil(() => liveMessages.length > 0);
      liveMessages.length = 0;

      await Bun.write(join(dir, "tables/meta_nodes.csv"), initialCyclicCsv);
      await waitUntil(() =>
        liveMessages.some(
          (m) =>
            typeof m === "object" &&
            "refused" in m &&
            m.refused.some((p) => p.code === "tables" && p.table === "meta_nodes"),
        ),
      );
      const refusedMsg = liveMessages.find(
        (m): m is Extract<CodeMessage, { readonly refused: unknown }> =>
          typeof m === "object" &&
          "refused" in m &&
          m.refused.some((p) => p.code === "tables" && p.table === "meta_nodes"),
      )!;
      expect(refusedMsg.refused).toContainEqual(
        expect.objectContaining({
          code: "tables",
          table: "meta_nodes",
          file: "tables/meta_nodes.csv",
          line: 2,
          column: 5,
          row: 0,
          rowId: "a|1",
          columnName: "requires",
          path: "a|1.requires",
        }),
      );
      expect((await fetch(liveUrl.origin)).status).toBe(200);
    } finally {
      ws.close();
    }
  } finally {
    await editor.stop?.();
    await env.dispose();
  }
});

test("explicitly rejects malformed table snapshots, invalid constants/subpackage invariants, and corrupt wire envelopes across computeProjectContentState, ContentStateSync, and buildLiveMainTableState", async () => {
  const dir = join(root, "explicit-error-boundaries");
  const files: Record<string, string> = {
    "takten.json": JSON.stringify(
      {
        name: "explicit-error-boundaries",
        tables: { dir: "tables", schema: "src/tables.ts" },
        subpackages: {
          "ch2-data": { tables: ["ch2_spawns"], locales: [] },
        },
      },
      null,
      2,
    ),
    "src/tables.ts": `
import { col, defineConstantsTable, defineDatabase, defineTable } from "@takten/tables/schema";

const floors = defineTable("floors", {
  key: "depth",
  columns: {
    depth: col.int({ min: 1 }),
    label: col.string(),
  },
});

const heroTraits = defineTable("hero_traits", {
  key: ["hero_id", "rank"],
  columns: {
    hero_id: col.id(),
    rank: col.int({ min: 1 }),
  },
});

const constants = defineConstantsTable("constants", {
  units: {
    ratio: col.num({ min: 0, max: 1 }),
    count: col.int({ min: 1 }),
  },
  entries: {
    drop_chance: "ratio",
    max_waves: "count",
  },
});

const openConstants = defineConstantsTable("open_constants", {
  typeColumn: "type",
  units: {
    ratio: col.num({ min: 0, max: 1 }),
    count: col.int({ min: 1 }),
  },
});

const inlineConstants = defineConstantsTable("inline_constants", {
  units: {
    ratio: col.num({ min: 0, max: 1 }),
  },
  entries: {
    custom_cap: col.int({ min: 1, max: 10 }),
  },
});

const ch2Spawns = defineTable("ch2_spawns", {
  groupBy: "floor",
  columns: {
    floor: col.ref(() => floors),
    enemy: col.string(),
  },
});

export const db = defineDatabase({
  dir: "tables",
  tables: { floors, heroTraits, constants, openConstants, inlineConstants, ch2Spawns },
});
`,
    "tables/floors.csv": "depth,label\n10,deep\n2,shallow\n",
    "tables/hero_traits.csv": "hero_id,rank\nclassic,1\n",
    "tables/constants.csv": "id,value,unit\ndrop_chance,0.5,ratio\nmax_waves,3,count\n",
    "tables/open_constants.csv": "id,type,value\nspawn_rate,ratio,0.25\n",
    "tables/inline_constants.csv": "id,value,unit\ncustom_cap,5,ratio\n",
    "tables/ch2_spawns.csv": "floor,enemy\n10,shade\n",
    "src/main.ts": `export const inputs = [];\nexport const configure = () => { throw new Error("unused"); };\n`,
    "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\nexport const kinds = [];\n`,
  };
  for (const [path, text] of Object.entries(files)) {
    await Bun.write(join(dir, path), text);
  }

  const { compileProjectTables } = await import("@takten/build");
  const env = await createEditorTestHost(dir);
  const project = await env.currentProject();
  const validCompiled = (await compileProjectTables(project, { validateAssets: false }))!;
  const validState = await computeProjectContentState(project, { tables: validCompiled });
  await env.dispose();

  // 1. `computeProjectContentState` explicit failure boundaries on malformed `options.tables` / `project` config:
  // 1a. Unknown table referenced by `project.config.subpackages`:
  await expect(
    computeProjectContentState(
      {
        ...project,
        config: {
          ...project.config,
          subpackages: {
            "ch2-data": {
              assets: [],
              scenes: [],
              tables: ["ghost_table"],
              locales: [],
              remote: false,
            },
          },
        },
      },
      { tables: validCompiled },
    ),
  ).rejects.toThrow(/unknown table "ghost_table"/);

  // 1b. Non-array `runtimeTables` entry:
  await expect(
    computeProjectContentState(project, {
      tables: {
        ...validCompiled,
        runtimeTables: {
          ...validCompiled.runtimeTables,
          floors: "not-an-array" as never,
        },
      },
    }),
  ).rejects.toThrow(/floors.*array/i);

  // 1c. Subpackage `groupBy` table with spoofed string group key (`floor: "10"` instead of safe integer)
  //     or missing compiled `@table/ch2_spawns.json` payload:
  await expect(
    computeProjectContentState(project, {
      tables: {
        ...validCompiled,
        runtimeTables: {
          ...validCompiled.runtimeTables,
          ch2_spawns: [{ floor: "10", enemy: "shade" }],
        },
      },
    }),
  ).rejects.toThrow(/ch2_spawns.*floor.*safe integer/i);

  await expect(
    computeProjectContentState(project, {
      tables: {
        ...validCompiled,
        compiledSubpackages: new Map(),
      },
    }),
  ).rejects.toThrow(/ch2_spawns.*subpackage/i);

  // 1d. Constants table missing required entry, undeclared entry, wrong unit, or missing/null value:
  for (const badConstants of [
    [{ id: "drop_chance", value: 0.5, unit: "ratio" }], // missing `max_waves`
    [
      { id: "drop_chance", value: 0.5, unit: "ratio" },
      { id: "max_waves", value: 3, unit: "count" },
      { id: "rogue_key", value: 1, unit: "count" },
    ],
    [
      { id: "drop_chance", value: 0.5, unit: "count" }, // wrong unit
      { id: "max_waves", value: 3, unit: "count" },
    ],
    [
      { id: "drop_chance", value: null, unit: "ratio" }, // null value
      { id: "max_waves", value: 3, unit: "count" },
    ],
  ]) {
    await expect(
      computeProjectContentState(project, {
        tables: {
          ...validCompiled,
          runtimeTables: {
            ...validCompiled.runtimeTables,
            constants: badConstants as never,
          },
        },
      }),
    ).rejects.toThrow(/constants/);
  }

  // 1e. Open `units` constants table (`entries === undefined`) and inline `entries` + `units` constants table
  //     reject undeclared unit values (and out-of-range values) with table, key, and typeColumn context:
  await expect(
    computeProjectContentState(project, {
      tables: {
        ...validCompiled,
        runtimeTables: {
          ...validCompiled.runtimeTables,
          open_constants: [{ id: "spawn_rate", type: "bogus_unit", value: "not-a-ratio" }],
        },
      },
    }),
  ).rejects.toThrow(
    /constants table "open_constants" constant "spawn_rate" has unknown type "bogus_unit"/,
  );

  await expect(
    computeProjectContentState(project, {
      tables: {
        ...validCompiled,
        runtimeTables: {
          ...validCompiled.runtimeTables,
          open_constants: [{ id: "spawn_rate", type: "ratio", value: 99 }],
        },
      },
    }),
  ).rejects.toThrow(/constants table "open_constants" constant "spawn_rate" has invalid "value"/);

  await expect(
    computeProjectContentState(project, {
      tables: {
        ...validCompiled,
        runtimeTables: {
          ...validCompiled.runtimeTables,
          inline_constants: [{ id: "custom_cap", value: 5, unit: "bogus_unit" }],
        },
      },
    }),
  ).rejects.toThrow(
    /constants table "inline_constants" constant "custom_cap" has unknown unit "bogus_unit"/,
  );

  // 2. `ContentStateSync` rejects structurally corrupt envelopes, mismatched `TableMeta.mode`,
  //    and `mainTables` rows violating `TableMeta.mode`, while preserving `lastValid`:
  let currentWire: unknown = JSON.parse(
    JSON.stringify({
      buildId: "eb-1",
      version: 1,
      meta: validState.meta,
      snapshot: validState.snapshot,
    }),
  );
  const wireErrors: unknown[] = [];
  const sync = new ContentStateSync(
    async () => currentWire,
    (err) => wireErrors.push(err),
    { buildId: "eb-1" },
  );
  await sync.refresh();
  expect(sync.state.state.status).toBe("ready");

  const corruptWirePayloads: unknown[] = [
    // Excess property on `{ rows }` envelope
    {
      buildId: "eb-1",
      version: 2,
      meta: validState.meta,
      snapshot: {
        ...validState.snapshot,
        mainTables: {
          ...validState.snapshot.mainTables,
          floors: { rows: [{ depth: 10, label: "deep" }], rogue: 1 },
        },
      },
    },
    // `compositeKey` mode with mismatched `keyTypes` length
    {
      buildId: "eb-1",
      version: 3,
      meta: {
        ...validState.meta,
        tables: validState.meta.tables.map((t) =>
          t.name === "hero_traits"
            ? {
                ...t,
                mode: { kind: "compositeKey", columns: ["hero_id", "rank"], keyTypes: ["string"] },
              }
            : t,
        ),
      },
      snapshot: validState.snapshot,
    },
    // String key `"10"` where `floors.mode` declares `keyType: "int"`
    {
      buildId: "eb-1",
      version: 4,
      meta: validState.meta,
      snapshot: {
        ...validState.snapshot,
        mainTables: {
          ...validState.snapshot.mainTables,
          floors: { rows: [{ depth: "10", label: "spoofed" }] },
        },
      },
    },
    // Duplicate composite keys in `{ rows }` envelope
    {
      buildId: "eb-1",
      version: 5,
      meta: validState.meta,
      snapshot: {
        ...validState.snapshot,
        mainTables: {
          ...validState.snapshot.mainTables,
          hero_traits: {
            rows: [
              { hero_id: "classic", rank: 1 },
              { hero_id: "classic", rank: 1 },
            ],
          },
        },
      },
    },
    // Missing main table in `snapshot.mainTables` when `meta.tables` declares `subpackage: null`
    {
      buildId: "eb-1",
      version: 6,
      meta: validState.meta,
      snapshot: {
        ...validState.snapshot,
        mainTables: {},
      },
    },
  ];

  for (const badWire of corruptWirePayloads) {
    wireErrors.length = 0;
    currentWire = badWire;
    await sync.refresh();
    expect(sync.state.state.status).toBe("error");
    expect(wireErrors).toHaveLength(1);
    expect(sync.requireContent().version).toBe(1);
  }

  // 3. `buildLiveMainTableState` explicitly fails on invalid scalar key types or duplicate composite keys:
  expect(() =>
    buildLiveMainTableState(
      validState.snapshot.mainTables,
      validState.meta,
      new Map<string, DataRoot>([
        ["tables/floors.csv", { bad_int_key: { $row: 0, label: "oops" } }],
      ]),
    ),
  ).toThrow(/floors.*depth.*safe integer/i);

  expect(() =>
    buildLiveMainTableState(
      validState.snapshot.mainTables,
      validState.meta,
      new Map<string, DataRoot>([
        [
          "tables/hero_traits.csv",
          {
            a: { $row: 0, hero_id: "classic", rank: 1 },
            b: { $row: 1, hero_id: "classic", rank: 1 },
          },
        ],
      ]),
    ),
  ).toThrow(/duplicate composite key/i);
});
