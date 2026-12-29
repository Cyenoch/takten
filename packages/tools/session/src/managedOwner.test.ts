import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DataKind, DataRoot } from "@takten/commands";
import { ComponentRegistry } from "@takten/scene";

import {
  ManagedInSourceEditError,
  ManagedSourceConflictError,
  ManagedVisualDirtyError,
  ProjectDocuments,
} from "./documents";
import { SessionHub } from "./hub";
import {
  canEditVisually,
  canWriteFromSource,
  CLEAN_MANAGED_OWNER,
  transitionAcquireSourceLock,
  transitionMarkVisualClean,
  transitionMarkVisualDirty,
  transitionReleaseSourceLock,
  transitionTransferSourceLock,
} from "./managedOwner";

let tempDir: string;
beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), "takten-managed-owner-"));
});
afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

const hashSha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

const buffer = (text: string, dirty = true, version = 1) => ({
  text,
  dirty,
  version,
  ownerSessionId: "editor",
  docId: "doc_1",
});

const MESSAGES_KIND: DataKind = {
  suffix: ".messages",
  parse: (text) => JSON.parse(text) as DataRoot,
  normalize: (data) => data as DataRoot,
  serialize: (data) => `${JSON.stringify(data, null, 2)}\n`,
  definedTargets: (data) =>
    Object.keys(data as Record<string, unknown>).map((key) => ({ kind: "message" as const, key })),
};

describe("ManagedEditOwner pure state machine", () => {
  test("enforces clean / visual / source mutual exclusion and explicit handoff", () => {
    expect(canEditVisually(CLEAN_MANAGED_OWNER)).toBe(true);
    expect(canWriteFromSource(CLEAN_MANAGED_OWNER, "s1")).toBe(true);

    const visual = transitionMarkVisualDirty(CLEAN_MANAGED_OWNER, 1);
    expect(visual).toEqual({ ok: true, owner: { mode: "visual", sessionRev: 1 } });
    if (!visual.ok) throw new Error("expected ok");
    expect(canWriteFromSource(visual.owner, "s1")).toBe(false);
    expect(transitionAcquireSourceLock(visual.owner, "s1", 2)).toEqual({
      ok: false,
      reason: "visual-dirty",
    });

    const cleaned = transitionMarkVisualClean(visual.owner);
    expect(cleaned).toEqual(CLEAN_MANAGED_OWNER);

    const source = transitionAcquireSourceLock(cleaned, "s1", 2);
    expect(source).toEqual({
      ok: true,
      owner: { mode: "source", ownerSessionId: "s1", docVersion: 2 },
    });
    if (!source.ok) throw new Error("expected source ok");
    expect(canEditVisually(source.owner)).toBe(false);
    expect(canWriteFromSource(source.owner, "s1")).toBe(true);
    expect(canWriteFromSource(source.owner, "s2")).toBe(false);

    // Visual edits blocked while in source lock; visual clean does not release source lock.
    expect(transitionMarkVisualDirty(source.owner, 2)).toEqual({
      ok: false,
      reason: "managed-in-source-edit",
      ownerSessionId: "s1",
    });
    expect(transitionMarkVisualClean(source.owner)).toEqual(source.owner);

    // Transfer to s2, then only s2 (or unowned release) releases back to clean.
    const transferred = transitionTransferSourceLock(source.owner, "s2", 3);
    expect(transferred).toEqual({
      ok: true,
      owner: { mode: "source", ownerSessionId: "s2", docVersion: 3 },
    });
    if (!transferred.ok) throw new Error("expected transfer ok");
    expect(transitionReleaseSourceLock(transferred.owner, "s1")).toEqual(transferred.owner);
    expect(transitionReleaseSourceLock(transferred.owner, "s2")).toEqual(CLEAN_MANAGED_OWNER);
  });
});

describe("ProjectDocuments ManagedEditOwner + saveManagedSource", () => {
  test.each(["preview", "snapshot"])(
    "%s rejects a newly arrived document before accepting the selection",
    async (mode) => {
      const root = join(tempDir, "added-" + mode);
      mkdirSync(root);
      const file = "new.messages";
      const path = join(root, file);
      let add = true;
      const docs = await ProjectDocuments.open(
        { root, assetsDir: join(root, "assets") },
        { registry: new ComponentRegistry(), dataKinds: [MESSAGES_KIND] },
        () => undefined,
        {
          getLiveManagedBuffers: () => {
            if (add) {
              add = false;
              writeFileSync(path, '{"title":"new"}');
            }
            return new Map();
          },
        },
      );
      const preview = () => docs.inspectData((data) => data.get(file));
      await expect(mode === "preview" ? preview() : docs.snapshot()).rejects.toMatchObject({
        code: "FILE_CHANGED",
        issues: [{ file }],
      });
      expect(await preview()).toEqual({ title: "new" });
    },
  );

  test("a preview validates disk membership after reading its model", async () => {
    const root = join(tempDir, "model-selection");
    mkdirSync(root);
    const file = "late.messages";
    const path = join(root, file);
    const docs = await ProjectDocuments.open(
      { root, assetsDir: join(root, "assets") },
      { registry: new ComponentRegistry(), dataKinds: [MESSAGES_KIND] },
      () => undefined,
    );
    await expect(
      docs.inspectData(() => {
        writeFileSync(path, '{"title":"new"}', { mode: 0 });
      }),
    ).rejects.toMatchObject({ code: "FILE_CHANGED", issues: [{ file }] });
    const preview = () => docs.inspectData((data) => data.get(file));
    await expect(preview()).rejects.toThrow(/late.messages/);
    chmodSync(path, 0o600);
    expect(await preview()).toEqual({ title: "new" });
  });

  test("unchanged size and mtime do not mask a rewrite, replacement or loss of access", async () => {
    const root = join(tempDir, "versions");
    mkdirSync(root);
    const file = "live.messages";
    const path = join(root, file);
    const write = (target: string, value: string) => {
      writeFileSync(target, JSON.stringify({ value }));
      utimesSync(target, 1, 1);
    };
    write(path, "a");
    const docs = await ProjectDocuments.open(
      { root, assetsDir: join(root, "assets") },
      { registry: new ComponentRegistry(), dataKinds: [MESSAGES_KIND] },
      () => undefined,
    );
    const preview = () => docs.inspectData((data) => data.get(file));
    expect(await preview()).toEqual({ value: "a" });
    write(path, "b");
    expect(await preview()).toEqual({ value: "b" });
    write(path + ".tmp", "c");
    renameSync(path + ".tmp", path);
    expect(await preview()).toEqual({ value: "c" });
    chmodSync(path, 0);
    await expect(preview()).rejects.toThrow(/live.messages/);
    chmodSync(path, 0o600);
    expect(await preview()).toEqual({ value: "c" });
    renameSync(path, path + ".tmp");
    symlinkSync(path + ".tmp", path);
    await expect(preview()).rejects.toThrow(/live.messages/);
    unlinkSync(path);
    expect(await preview()).toBeUndefined();
  });

  test("data previews follow source handoff, disk changes and conflicting visual edits", async () => {
    const root = join(tempDir, "data-preview");
    mkdirSync(root);
    const file = "game.messages";
    const path = join(root, file);
    writeFileSync(path, '{"title":"saved"}');
    const managed = new Map<string, ReturnType<typeof buffer>>();
    const docs = await ProjectDocuments.open(
      { root, assetsDir: join(root, "assets") },
      { registry: new ComponentRegistry(), dataKinds: [MESSAGES_KIND] },
      () => undefined,
      { getLiveManagedBuffers: () => managed },
    );
    const preview = () => docs.inspectData((data) => data.get(file));
    await docs.acquireSourceEdit(file, "editor", 1);
    await expect(preview()).rejects.toThrow(/game.messages.*unavailable/);
    managed.set(file, buffer('{"title":"draft"}'));
    expect(await preview()).toEqual({ title: "draft" });
    managed.set(file, buffer('{"title":"saved"}', false, 2));
    writeFileSync(path, '{"title":"newer"}');
    expect(await preview()).toEqual({ title: "newer" });
    expect((await docs.snapshot()).files).not.toHaveProperty(file);
    unlinkSync(path);
    expect(await preview()).toBeUndefined();
    await expect(docs.readFile(file)).rejects.toMatchObject({ code: "DOCUMENT_NOT_FOUND" });
    expect((await docs.snapshot()).files).not.toHaveProperty(file);
    expect(docs.getManagedOwner(file).mode).toBe("source");
    writeFileSync(path, '{"title":"saved"}');
    managed.clear();
    await docs.handoffSourceEdit(file);
    expect(await preview()).toEqual({ title: "saved" });
    writeFileSync(path, '{"title":"external"}');
    expect(await preview()).toEqual({ title: "external" });
    await docs.run("data.set", { file, path: ["title"], value: "visual" }, "user:a");
    expect(await preview()).toEqual({ title: "visual" });
    writeFileSync(path, '{"title":"conflict"}');
    await expect(preview()).rejects.toMatchObject({ code: "CONFLICT" });
  });

  test("data previews reject disk changes during source selection", async () => {
    const root = join(tempDir, "changed-during-preview");
    mkdirSync(root);
    const file = "game.messages";
    const path = join(root, file);
    writeFileSync(path, '{"title":"saved"}');
    const docs = await ProjectDocuments.open(
      { root, assetsDir: join(root, "assets") },
      { registry: new ComponentRegistry(), dataKinds: [MESSAGES_KIND] },
      () => undefined,
      {
        getLiveManagedBuffers: () => {
          writeFileSync(path, '{"title":"changed"}');
          return new Map();
        },
      },
    );
    const preview = () => docs.inspectData((data) => data.get(file));
    await expect(preview()).rejects.toMatchObject({ code: "FILE_CHANGED" });
    expect(await preview()).toEqual({ title: "changed" });
  });

  test.each(["script.ts", "managed.messages"])(
    "a preview rejects a raw base change to %s while selecting the model",
    async (file) => {
      const root = join(tempDir, "source-base-" + file);
      mkdirSync(root);
      const path = join(root, file);
      const saved = '{"title":"saved"}';
      writeFileSync(path, saved);
      const source = { ...buffer('{"title":"draft"}'), baseHash: hashSha256(saved) };
      const docs = await ProjectDocuments.open(
        { root, assetsDir: join(root, "assets") },
        { registry: new ComponentRegistry(), dataKinds: [MESSAGES_KIND] },
        () => undefined,
        { getLiveSourceBuffers: () => new Map([[file, source]]) },
      );
      await expect(
        docs.inspectData(() => writeFileSync(path, "\ufeff" + saved)),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        issues: [{ file }],
      });
    },
  );

  test("snapshots resolve source text and reject absent, invalid or externally changed drafts", async () => {
    const root = join(tempDir, "snapshot");
    mkdirSync(root);
    const file = "game.scene";
    const code = "game.ts";
    writeFileSync(join(root, file), '{"entities":{}}');
    writeFileSync(join(root, code), "let x=0");
    const managed = new Map<string, ReturnType<typeof buffer>>();
    const source = new Map([
      [
        code,
        { text: "let x=1", version: 2, ownerSessionId: "code", baseHash: hashSha256("let x=0") },
      ],
    ]);
    const docs = await ProjectDocuments.open(
      { root, assetsDir: join(root, "assets") },
      { registry: new ComponentRegistry() },
      () => undefined,
      { getLiveManagedBuffers: () => managed, getLiveSourceBuffers: () => source },
    );
    const before = await docs.snapshot();
    expect(before.files[code]).toBe("let x=1");
    await docs.acquireSourceEdit(file, "editor", 1);
    await expect(docs.snapshot()).rejects.toThrow(/game.scene.*unavailable/);
    managed.set(file, buffer("invalid"));
    await expect(docs.snapshot()).rejects.toThrow(/game.scene/);
    managed.set(file, buffer('{"entities":{"accepted":{}}}'));
    const captured = await docs.snapshot();
    expect(captured.files[file]).toBe(managed.get(file)!.text);
    expect(await docs.readFile(file, captured.revision)).toMatchObject({
      content: { entities: { accepted: {} } },
    });
    await docs.handoffSourceEdit(file);
    managed.clear();
    await expect(docs.snapshot(before.revision)).rejects.toThrow("revision changed");
    await docs.run("document.write", { file, document: null }, "user:a");
    expect((await docs.snapshot()).deleted).toEqual([file]);
    writeFileSync(join(root, code), "let x=2");
    await expect(docs.snapshot()).rejects.toThrow(/game.ts.*changed on disk/);
  });
  test("blocks source writes on visual dirty, blocks visual/MCP writes with MANAGED_IN_SOURCE_EDIT, saves only target file, and retains lock until handoff", async () => {
    const root = join(tempDir, "mutual-exclusion");
    mkdirSync(join(root, "assets"), { recursive: true });
    mkdirSync(join(root, "scenes"), { recursive: true });
    writeFileSync(join(root, "scenes/a.scene"), JSON.stringify({ entities: {} }, null, 2) + "\n");
    writeFileSync(join(root, "scenes/b.scene"), JSON.stringify({ entities: {} }, null, 2) + "\n");

    const registry = new ComponentRegistry();
    const documents = await ProjectDocuments.open(
      { root, assetsDir: join(root, "assets") },
      { registry, dataKinds: [MESSAGES_KIND] },
      () => undefined,
    );

    // 1. Make scenes/b.scene visually dirty.
    await documents.run(
      "entity.create",
      { file: "scenes/b.scene", entity: "hero", components: {} },
      "user:visual",
    );
    expect(documents.getManagedOwner("scenes/b.scene").mode).toBe("visual");
    expect(documents.state.unsaved).toEqual(["scenes/b.scene"]);

    // Source lock & save on visually dirty scenes/b.scene MUST be rejected.
    await expect(documents.acquireSourceEdit("scenes/b.scene", "src-1", 2)).rejects.toBeInstanceOf(
      ManagedVisualDirtyError,
    );
    const bDisk = readFileSync(join(root, "scenes/b.scene"), "utf8");
    await expect(
      documents.saveManagedSource("scenes/b.scene", '{"entities":{}}', hashSha256(bDisk), {
        ownerSessionId: "src-1",
      }),
    ).rejects.toBeInstanceOf(ManagedVisualDirtyError);

    // 2. Acquire source lock on clean scenes/a.scene.
    const locked = await documents.acquireSourceEdit("scenes/a.scene", "src-1", 2);
    expect(locked).toEqual({ mode: "source", ownerSessionId: "src-1", docVersion: 2 });

    // Visual & MCP writes to scenes/a.scene MUST be rejected with MANAGED_IN_SOURCE_EDIT.
    await expect(
      documents.run(
        "entity.create",
        { file: "scenes/a.scene", entity: "villain", components: {} },
        "agent:mcp",
      ),
    ).rejects.toBeInstanceOf(ManagedInSourceEditError);

    // Verify SessionHub surfaces code === "MANAGED_IN_SOURCE_EDIT" to MCP/visual clients!
    const hub = new SessionHub(documents, () => {});
    const replies: unknown[] = [];
    const client = hub.connect((msg) => replies.push(msg), { kind: "agent", id: "mcp-1" });
    await client.receive(
      JSON.stringify({
        id: 1,
        request: {
          type: "run",
          name: "entity.create",
          input: { file: "scenes/a.scene", entity: "villain", components: {} },
        },
      }),
    );
    const reply = replies.find((m) => (m as { type?: string }).type === "reply") as {
      error: { code: string } | null;
    };
    expect(reply.error?.code).toBe("MANAGED_IN_SOURCE_EDIT");
    client.close();
    hub.dispose();

    // 3. saveManagedSource writes ONLY scenes/a.scene; scenes/b.scene remains unsaved and untouched on disk!
    const aDisk = readFileSync(join(root, "scenes/a.scene"), "utf8");
    // Wrong hash triggers ManagedSourceConflictError.
    await expect(
      documents.saveManagedSource(
        "scenes/a.scene",
        JSON.stringify({ entities: { box: {} } }),
        "wrong-hash",
        { ownerSessionId: "src-1", docVersion: 2 },
      ),
    ).rejects.toBeInstanceOf(ManagedSourceConflictError);

    const saved = await documents.saveManagedSource(
      "scenes/a.scene",
      JSON.stringify({ entities: { box: {} } }),
      hashSha256(aDisk),
      { ownerSessionId: "src-1", docVersion: 2 },
    );
    expect(saved.file).toBe("scenes/a.scene");
    expect(readFileSync(join(root, "scenes/a.scene"), "utf8")).toContain('"box"');
    // scenes/b.scene MUST NOT have been written to disk!
    expect(readFileSync(join(root, "scenes/b.scene"), "utf8")).toBe(bDisk);
    expect(documents.state.unsaved).toEqual(["scenes/b.scene"]);

    // 4. Save MUST NOT automatically release source write lock!
    expect(documents.getManagedOwner("scenes/a.scene").mode).toBe("source");
    await expect(
      documents.run(
        "entity.create",
        { file: "scenes/a.scene", entity: "stillBlocked", components: {} },
        "user:visual",
      ),
    ).rejects.toBeInstanceOf(ManagedInSourceEditError);

    // 5. Explicit handoff releases back to clean, allowing visual edits again.
    const released = await documents.handoffSourceEdit("scenes/a.scene", "src-1");
    expect(released).toEqual(CLEAN_MANAGED_OWNER);
    await documents.run(
      "entity.create",
      { file: "scenes/a.scene", entity: "nowAllowed", components: {} },
      "user:visual",
    );
    expect(documents.getManagedOwner("scenes/a.scene").mode).toBe("visual");
  });

  test("saveManagedSource never bypasses checkTargetsRemovable / codeGuard when deleting referenced keys", async () => {
    const root = join(tempDir, "guard-check");
    mkdirSync(join(root, "assets"), { recursive: true });
    mkdirSync(join(root, "i18n"), { recursive: true });
    const initial = `${JSON.stringify({ greeting: "Hello", unused: "Bye" }, null, 2)}\n`;
    writeFileSync(join(root, "i18n/zh-CN.messages"), initial);

    let guardAllow = false;
    const documents = await ProjectDocuments.open(
      { root, assetsDir: join(root, "assets") },
      { registry: new ComponentRegistry(), dataKinds: [MESSAGES_KIND] },
      () => undefined,
      {
        codeGuard: {
          checkCodeReferences: ({ targets }) => {
            if (!guardAllow && targets.some((t) => t.kind === "message" && t.key === "greeting")) {
              return {
                ok: false,
                reason: 'message key "greeting" is still referenced in src/main.ts',
              };
            }
            return { ok: true };
          },
        },
      },
    );

    await documents.acquireSourceEdit("i18n/zh-CN.messages", "src-1", 2);

    // Deleting referenced key `greeting` MUST be rejected by codeGuard!
    await expect(
      documents.saveManagedSource(
        "i18n/zh-CN.messages",
        JSON.stringify({ unused: "Bye" }),
        hashSha256(initial),
        { ownerSessionId: "src-1", docVersion: 2 },
      ),
    ).rejects.toThrow("greeting");
    expect(readFileSync(join(root, "i18n/zh-CN.messages"), "utf8")).toBe(initial);

    // Deleting unreferenced key `unused` succeeds when guard returns ok.
    const saved = await documents.saveManagedSource(
      "i18n/zh-CN.messages",
      JSON.stringify({ greeting: "Hello" }),
      hashSha256(initial),
      { ownerSessionId: "src-1", docVersion: 2 },
    );
    expect(saved.normalizedText).toContain("greeting");
    expect(saved.normalizedText).not.toContain("unused");
  });

  test("saveManagedSource conflict on externally UTF-8 BOM-prefixed file returns raw-byte diskHash so retry succeeds (#16-7)", async () => {
    const root = join(tempDir, "bom-conflict");
    mkdirSync(join(root, "assets"), { recursive: true });
    mkdirSync(join(root, "scenes"), { recursive: true });
    const initial = `${JSON.stringify({ entities: { hero: {} } }, null, 2)}\n`;
    writeFileSync(join(root, "scenes/a.scene"), initial);

    // Concurrent external write replaces disk content with UTF-8 BOM-prefixed bytes right before atomic swap.
    const bomBytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(`${JSON.stringify({ entities: { hero: {}, external: {} } }, null, 2)}\n`, "utf8"),
    ]);
    let liveBufferCalls = 0;

    const documents = await ProjectDocuments.open(
      { root, assetsDir: join(root, "assets") },
      { registry: new ComponentRegistry() },
      () => undefined,
      {
        getLiveManagedBuffers: () => {
          liveBufferCalls += 1;
          // 1st call is pre-write validation; 2nd call runs inside writeFileAtomic's beforeSwap critical section.
          if (liveBufferCalls === 2) {
            writeFileSync(join(root, "scenes/a.scene"), bomBytes);
          }
          return new Map();
        },
      },
    );
    await documents.acquireSourceEdit("scenes/a.scene", "src-1", 1);

    let conflict: ManagedSourceConflictError | null = null;
    try {
      await documents.saveManagedSource(
        "scenes/a.scene",
        JSON.stringify({ entities: { hero: {}, local: {} } }),
        hashSha256(initial),
        { ownerSessionId: "src-1", docVersion: 1 },
      );
    } catch (error) {
      if (error instanceof ManagedSourceConflictError) conflict = error;
      else throw error;
    }

    expect(conflict).not.toBeNull();
    // diskHash MUST match the raw on-disk bytes (including BOM), NOT the BOM-stripped text!
    const expectedRawHash = new Bun.CryptoHasher("sha256").update(bomBytes).digest("hex");
    expect(conflict?.diskHash).toBe(expectedRawHash);
    expect(conflict?.diskText?.startsWith("\uFEFF")).toBe(false);

    // Retrying with the conflict's returned diskHash must succeed cleanly.
    const retried = await documents.saveManagedSource(
      "scenes/a.scene",
      JSON.stringify({ entities: { hero: {}, merged: {} } }),
      conflict?.diskHash ?? null,
      { ownerSessionId: "src-1", docVersion: 2 },
    );
    expect(retried.normalizedText).toContain('"merged"');
  });
});
