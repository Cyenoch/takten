import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";

import {
  applyTextContentChanges,
  CLOSED_DOC_STATE,
  LspDocumentTable,
  transitionChangeEditor,
  transitionCloseEditor,
  transitionDiskChanged,
  transitionMarkSaved,
  transitionOpenAnchor,
  transitionOpenEditor,
  transitionTakeOverEditor,
} from "./documents";
import { resolveTscExecutable } from "./resolveTsc";

describe("LspDocState pure transitions", () => {
  const uri = "file:///proj/src/main.ts";
  const languageId = "typescript";

  test("upgrades anchor-only to editor-open without duplicate didOpen and falls back on close", () => {
    const anchored = transitionOpenAnchor(CLOSED_DOC_STATE, {
      uri,
      languageId,
      diskText: "export const x = 1;\n",
    });
    expect(anchored.state).toEqual({
      kind: "anchor-only",
      uri,
      languageId,
      version: 1,
    });
    expect(anchored.notification?.method).toBe("textDocument/didOpen");

    // Simulate external disk update advancing anchor version to 3 before editor opens.
    const diskUpdated1 = transitionDiskChanged(anchored.state, {
      diskText: "export const x = 2;\n",
      diskHash: "h2",
    });
    const diskUpdated2 = transitionDiskChanged(diskUpdated1.state, {
      diskText: "export const x = 3;\n",
      diskHash: "h3",
    });
    expect(diskUpdated2.state).toEqual({
      kind: "anchor-only",
      uri,
      languageId,
      version: 3,
    });

    // Upgrade anchor-only -> editor-open continues version 3 and sends NO duplicate didOpen.
    const opened = transitionOpenEditor(diskUpdated2.state, {
      uri,
      languageId,
      sessionId: "sess-1",
      diskText: "export const x = 3;\n",
      baseHash: "h3",
    });
    expect(opened.access).toBe("rw");
    expect(opened.notification).toBeUndefined();
    expect(opened.state).toMatchObject({
      kind: "editor-open",
      docId: "doc_1",
      uri,
      languageId,
      version: 3,
      text: "export const x = 3;\n",
      dirty: false,
      isAnchor: true,
      ownerSessionId: "sess-1",
      baseHash: "h3",
    });

    // Clean close falls back to anchor-only at version 3 with no didClose.
    const closedClean = transitionCloseEditor(opened.state, {
      sessionId: "sess-1",
      diskText: "export const x = 3;\n",
    });
    expect(closedClean.closedOwner).toBe(true);
    expect(closedClean.notification).toBeUndefined();
    expect(closedClean.state).toEqual({
      kind: "anchor-only",
      uri,
      languageId,
      version: 3,
    });
  });

  test("enforces single-owner rw/ro, monotonic versions, takeOver, and dirty fallback on close", () => {
    const opened1 = transitionOpenEditor(CLOSED_DOC_STATE, {
      uri,
      languageId,
      sessionId: "tab-a",
      diskText: "let v = 10;\n",
      baseHash: "hash-0",
    });
    expect(opened1.access).toBe("rw");
    expect(opened1.notification?.method).toBe("textDocument/didOpen");

    // Second session gets read-only access without stealing ownership.
    const opened2 = transitionOpenEditor(opened1.state, {
      uri,
      languageId,
      sessionId: "tab-b",
      diskText: "let v = 10;\n",
      baseHash: "hash-0",
    });
    expect(opened2.access).toBe("ro");
    expect(opened2.state.ownerSessionId).toBe("tab-a");

    // Read-only session cannot mutate.
    const rejectedRo = transitionChangeEditor(opened2.state, {
      sessionId: "tab-b",
      version: 2,
      changes: [{ text: "let v = 99;\n" }],
    });
    expect(rejectedRo).toEqual({ ok: false, reason: "read-only", currentVersion: 1 });

    // Non-monotonic version from owner is rejected.
    const rejectedStale = transitionChangeEditor(opened1.state, {
      sessionId: "tab-a",
      version: 1,
      changes: [{ text: "let v = 11;\n" }],
    });
    expect(rejectedStale).toEqual({
      ok: false,
      reason: "non-monotonic-version",
      currentVersion: 1,
    });

    // Valid range edit from owner advances version and marks dirty.
    const edited = transitionChangeEditor(opened1.state, {
      sessionId: "tab-a",
      version: 2,
      changes: [
        {
          range: { startLine: 1, startColumn: 9, endLine: 1, endColumn: 11 },
          text: "20",
        },
      ],
    });
    expect(edited.ok).toBe(true);
    if (!edited.ok) throw new Error("expected ok");
    expect(edited.state.text).toBe("let v = 20;\n");
    expect(edited.state.dirty).toBe(true);
    expect(edited.state.version).toBe(2);

    // Explicit takeOver transfers rw to tab-b while preserving version 2 and unsaved draft.
    const taken = transitionTakeOverEditor(edited.state, "tab-b");
    expect(taken.ok).toBe(true);
    if (!taken.ok) throw new Error("expected ok");
    expect(taken.previousOwnerSessionId).toBe("tab-a");
    expect(taken.state.ownerSessionId).toBe("tab-b");
    expect(taken.state.version).toBe(2);
    expect(taken.state.text).toBe("let v = 20;\n");

    // If non-owner tab-a closes, tab-b remains open.
    const nonOwnerClose = transitionCloseEditor(taken.state, {
      sessionId: "tab-a",
      diskText: "let v = 10;\n",
    });
    expect(nonOwnerClose.closedOwner).toBe(false);
    expect(nonOwnerClose.state).toBe(taken.state);

    // Promote to anchor while open, then close dirty tab-b -> reverts tsc to diskText at version 3!
    const anchoredOpen = transitionOpenAnchor(taken.state, {
      uri,
      languageId,
      diskText: "let v = 10;\n",
    });
    const dirtyClose = transitionCloseEditor(anchoredOpen.state, {
      sessionId: "tab-b",
      diskText: "let v = 10;\n",
    });
    expect(dirtyClose.closedOwner).toBe(true);
    expect(dirtyClose.state).toEqual({
      kind: "anchor-only",
      uri,
      languageId,
      version: 3,
    });
    expect(dirtyClose.notification).toEqual({
      method: "textDocument/didChange",
      params: {
        textDocument: { uri, version: 3 },
        contentChanges: [{ text: "let v = 10;\n" }],
      },
    });
  });

  test("transitionMarkSaved preserves dirty when superseded by newer edit during disk write", () => {
    const opened = transitionOpenEditor(CLOSED_DOC_STATE, {
      uri,
      languageId,
      sessionId: "s1",
      diskText: '{"a":1}\n',
      baseHash: "h0",
    });
    const v2 = transitionChangeEditor(opened.state, {
      sessionId: "s1",
      version: 2,
      changes: [{ text: '{"a": 2}' }],
    });
    if (!v2.ok) throw new Error("expected v2 ok");

    // User types again (v3) while v2 is being saved to disk.
    const v3 = transitionChangeEditor(v2.state, {
      sessionId: "s1",
      version: 3,
      changes: [{ text: '{"a": 3}' }],
    });
    if (!v3.ok) throw new Error("expected v3 ok");

    const supersededSave = transitionMarkSaved(v3.state, {
      sessionId: "s1",
      savedVersion: 2,
      saveRevision: 1,
      baseHash: "h2",
      normalizedText: '{\n  "a": 2\n}\n',
    });
    if (!supersededSave.ok) throw new Error("expected supersededSave ok");
    expect(supersededSave.superseded).toBe(true);
    expect(supersededSave.notification).toBeUndefined();
    expect(supersededSave.state).toEqual({
      ...v3.state,
      dirty: true,
      text: '{"a": 3}',
      baseHash: "h2",
      lastSaveRevision: 1,
    });

    // Rejects non-owner or replayed saveRevision.
    expect(
      transitionMarkSaved(supersededSave.state, {
        sessionId: "s2",
        savedVersion: 3,
        saveRevision: 2,
        baseHash: "h3",
      }),
    ).toEqual({ ok: false, reason: "not-owner" });
    expect(
      transitionMarkSaved(supersededSave.state, {
        sessionId: "s1",
        savedVersion: 3,
        saveRevision: 1,
        baseHash: "h3",
      }),
    ).toEqual({ ok: false, reason: "stale-save-revision" });

    expect(
      transitionMarkSaved(supersededSave.state, {
        sessionId: "s1",
        savedVersion: 3,
        saveRevision: 2,
        baseHash: "h3",
        expectedDocId: "doc_999_stale",
      }),
    ).toEqual({ ok: false, reason: "doc-instance-mismatch" });

    // Saving v3 with canonical normalization clears dirty and advances version to 4.
    const cleanSave = transitionMarkSaved(supersededSave.state, {
      sessionId: "s1",
      savedVersion: 3,
      saveRevision: 2,
      baseHash: "h3",
      normalizedText: '{\n  "a": 3\n}\n',
    });
    if (!cleanSave.ok) throw new Error("expected cleanSave ok");
    expect(cleanSave.superseded).toBe(false);
    expect(cleanSave.state).toMatchObject({
      kind: "editor-open",
      version: 4,
      text: '{\n  "a": 3\n}\n',
      dirty: false,
      baseHash: "h3",
      lastSaveRevision: 2,
    });
    expect(cleanSave.notification?.method).toBe("textDocument/didChange");
  });

  test("applyTextContentChanges handles multi-line CRLF and emoji UTF-16 offsets accurately", () => {
    const text = "const a = '🔥';\r\nconst b = 1;\r\n";
    // Replace '1' on line 2 col 11..12 with '42', and '🔥' (2 UTF-16 code units at col 12..14) with '🚀'
    const patched = applyTextContentChanges(text, [
      { range: { startLine: 2, startColumn: 11, endLine: 2, endColumn: 12 }, text: "42" },
      { range: { startLine: 1, startColumn: 12, endLine: 1, endColumn: 14 }, text: "🚀" },
    ]);
    expect(patched).toBe("const a = '🚀';\r\nconst b = 42;\r\n");
  });

  test("LspDocumentTable enumerates deterministic replayEntries and tracks dirty TS buffers", () => {
    const table = new LspDocumentTable();
    table.set(
      "src/b.ts",
      transitionOpenAnchor(CLOSED_DOC_STATE, {
        uri: "file:///p/src/b.ts",
        languageId: "typescript",
        diskText: "export const b = 1;\n",
      }).state,
    );
    const openA = transitionOpenEditor(CLOSED_DOC_STATE, {
      uri: "file:///p/src/a.ts",
      languageId: "typescript",
      sessionId: "s1",
      diskText: "export const a = 1;\n",
      baseHash: "ha",
    });
    const dirtyA = transitionChangeEditor(openA.state, {
      sessionId: "s1",
      version: 2,
      changes: [{ text: "export const a = 2;\n" }],
    });
    if (!dirtyA.ok) throw new Error("expected dirtyA");
    table.set("src/a.ts", dirtyA.state);

    expect(table.hasDirtyTsDocuments()).toBe(true);
    expect(table.replayEntries()).toEqual([
      {
        file: "src/a.ts",
        kind: "editor-open",
        uri: "file:///p/src/a.ts",
        languageId: "typescript",
        version: 2,
        text: "export const a = 2;\n",
        dirty: true,
      },
      {
        file: "src/b.ts",
        kind: "anchor-only",
        uri: "file:///p/src/b.ts",
        languageId: "typescript",
        version: 1,
      },
    ]);
  });
});

describe("resolveTscExecutable requireEngineBinary", () => {
  test("ignores matching project node_modules/typescript when requireEngineBinary is true", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "takten-resolve-tsc-"));
    try {
      const engineResolved = await Effect.runPromise(
        resolveTscExecutable(tmp, { requireEngineBinary: true }),
      );
      expect(engineResolved.source).toBe("engine");

      // Create a fake matching-version typescript + platform binary inside <tmp>/node_modules!
      const platformName = `@typescript/typescript-${process.platform}-${process.arch}`;
      const tsDir = join(tmp, "node_modules/typescript");
      const platDir = join(tmp, "node_modules", platformName);
      mkdirSync(tsDir, { recursive: true });
      mkdirSync(join(platDir, "lib"), { recursive: true });
      writeFileSync(
        join(tsDir, "package.json"),
        JSON.stringify({ name: "typescript", version: engineResolved.version }),
      );
      writeFileSync(
        join(platDir, "package.json"),
        JSON.stringify({ name: platformName, version: engineResolved.version }),
      );
      const binName = process.platform === "win32" ? "tsc.exe" : "tsc";
      const fakeBin = join(platDir, "lib", binName);
      writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n");
      chmodSync(fakeBin, 0o755);

      const defaultResolved = await Effect.runPromise(resolveTscExecutable(tmp));
      expect(defaultResolved.source).toBe("project");
      expect(realpathSync(defaultResolved.executable)).toBe(realpathSync(fakeBin));

      const strictEngine = await Effect.runPromise(
        resolveTscExecutable(tmp, { requireEngineBinary: true }),
      );
      expect(strictEngine.source).toBe("engine");
      expect(realpathSync(strictEngine.executable)).toBe(realpathSync(engineResolved.executable));
      expect(dirname(strictEngine.executable)).not.toBe(dirname(fakeBin));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
