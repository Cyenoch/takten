import { describe, expect, test } from "bun:test";

import type { DataRepairState } from "../../client/api";
import {
  INITIAL_REPAIR_MODEL,
  acceptLatestRepairBaselines,
  applyRefreshedRepairState,
  applyRepairLoadError,
  applyRepairSaveResponse,
  beginRepairLoading,
  buildRepairSavePayload,
  discardRepairDraft,
  updateRepairDraft,
} from "./repairState";

const BASE_STATE: DataRepairState = {
  active: true,
  reason: "Failed to parse tables/weapons.csv",
  files: [
    {
      path: "tables/weapons.csv",
      kind: "table",
      text: "id,damage\nsword,bad\n",
      version: "v1",
      error: "invalid int",
    },
    {
      path: "locales/en.messages",
      kind: "i18n",
      text: '{"ok":"OK"}\n',
      version: "v1",
    },
    {
      path: "tables/missing.csv",
      kind: "table",
      text: null,
      version: "",
      error: "file missing on disk",
    },
  ],
};

describe("repairState baseline preservation, missing files, & busy/conflict 409", () => {
  test("preserves original expectedText baseline across refresh (Re-check) and flags drift as conflict", () => {
    let model = applyRefreshedRepairState(INITIAL_REPAIR_MODEL, BASE_STATE);
    model = updateRepairDraft(model, "tables/weapons.csv", "id,damage\nsword,10\n");
    model = updateRepairDraft(model, "locales/en.messages", '{"ok":"Fine"}\n');

    // External disk edit changed weapons.csv while user had an uncommitted draft;
    // en.messages converged to the user's exact text.
    const refreshed = applyRefreshedRepairState(model, {
      ...BASE_STATE,
      files: [
        {
          path: "tables/weapons.csv",
          kind: "table",
          text: "id,damage\nsword,external_edit\n",
          version: "v2",
          error: "invalid int",
        },
        {
          path: "locales/en.messages",
          kind: "i18n",
          text: '{"ok":"Fine"}\n',
          version: "v2",
        },
        BASE_STATE.files[2]!,
      ],
    });

    // Draft is preserved WITH its original expectedText (NOT silently rebased to external_edit!).
    expect(refreshed.drafts.get("tables/weapons.csv")).toEqual({
      text: "id,damage\nsword,10\n",
      expectedText: "id,damage\nsword,bad\n",
    });
    expect(refreshed.drafts.has("locales/en.messages")).toBe(false);
    // Refresh immediately enters conflict phase so user cannot silently overwrite external edit.
    expect(refreshed.phase.kind).toBe("conflict");
    if (refreshed.phase.kind === "conflict") {
      expect(refreshed.phase.files).toEqual(["tables/weapons.csv"]);
    }
    // Normal save STILL sends original baseline expectedText ("sword,bad").
    expect(buildRepairSavePayload(refreshed)).toEqual([
      {
        path: "tables/weapons.csv",
        text: "id,damage\nsword,10\n",
        expectedText: "id,damage\nsword,bad\n",
      },
    ]);

    // Only explicit overwrite rebases expectedText onto latest disk text.
    const rebased = acceptLatestRepairBaselines(refreshed);
    expect(buildRepairSavePayload(rebased)).toEqual([
      {
        path: "tables/weapons.csv",
        text: "id,damage\nsword,10\n",
        expectedText: "id,damage\nsword,external_edit\n",
      },
    ]);
  });

  test("distinguishes missing file (expectedText: null) from empty file (expectedText: '')", () => {
    let model = applyRefreshedRepairState(INITIAL_REPAIR_MODEL, BASE_STATE);
    model = updateRepairDraft(model, "tables/missing.csv", "id\nsword\n");

    expect(buildRepairSavePayload(model)).toEqual([
      {
        path: "tables/missing.csv",
        text: "id\nsword\n",
        expectedText: null,
      },
    ]);
  });

  test("preserves all drafts and baselines on busy 409 without treating it as normal save", () => {
    let model = applyRefreshedRepairState(INITIAL_REPAIR_MODEL, BASE_STATE);
    model = updateRepairDraft(model, "tables/weapons.csv", "id,damage\nsword,10\n");
    const payload = buildRepairSavePayload(model);

    const busy = applyRepairSaveResponse(model, payload, {
      recovered: false,
      busy: true,
      error: "save already in progress",
      state: BASE_STATE,
    });
    expect(busy.phase).toEqual({
      kind: "busy",
      message: "save already in progress",
    });
    expect(busy.drafts.get("tables/weapons.csv")).toEqual({
      text: "id,damage\nsword,10\n",
      expectedText: "id,damage\nsword,bad\n",
    });
  });

  test("freezes edits while saving and clears only matching submitted drafts on success", () => {
    let model = applyRefreshedRepairState(INITIAL_REPAIR_MODEL, BASE_STATE);
    model = updateRepairDraft(model, "tables/weapons.csv", "id,damage\nsword,10\n");

    const payload = buildRepairSavePayload(model);
    const saving = { ...model, phase: { kind: "saving" } as const };
    expect(updateRepairDraft(saving, "tables/weapons.csv", "id,damage\nsword,99\n")).toBe(saving);

    const withExtraDraft = {
      ...saving,
      drafts: new Map([
        [
          "tables/weapons.csv",
          { text: "id,damage\nsword,10\n", expectedText: "id,damage\nsword,bad\n" },
        ],
        ["locales/en.messages", { text: '{"ok":"Draft"}\n', expectedText: '{"ok":"OK"}\n' }],
      ]),
    };

    const done = applyRepairSaveResponse(withExtraDraft, payload, {
      recovered: false,
      state: {
        active: true,
        reason: "other error",
        files: [
          {
            path: "tables/weapons.csv",
            kind: "table",
            text: "id,damage\nsword,10\n",
            version: "v2",
          },
          {
            path: "locales/en.messages",
            kind: "i18n",
            text: '{"ok":"OK"}\n',
            version: "v1",
            error: "err",
          },
        ],
      },
    });
    expect(done.drafts.has("tables/weapons.csv")).toBe(false);
    expect(done.drafts.get("locales/en.messages")?.text).toBe('{"ok":"Draft"}\n');
  });

  test("preserves user drafts and original baseline on 409 conflict until user discards or explicitly overwrites", () => {
    let model = applyRefreshedRepairState(INITIAL_REPAIR_MODEL, BASE_STATE);
    model = updateRepairDraft(model, "tables/weapons.csv", "id,damage\nsword,25\n");
    const payload = buildRepairSavePayload(model);

    const conflicted = applyRepairSaveResponse(model, payload, {
      recovered: false,
      conflict: true,
      files: ["tables/weapons.csv"],
      error: "tables/weapons.csv changed on disk",
      state: {
        active: true,
        reason: "Failed to parse tables/weapons.csv",
        files: [
          {
            path: "tables/weapons.csv",
            kind: "table",
            text: "id,damage\nsword,external\n",
            version: "v2",
            error: "invalid int",
          },
          BASE_STATE.files[1]!,
          BASE_STATE.files[2]!,
        ],
      },
    });

    expect(conflicted.phase.kind).toBe("conflict");
    // Original expectedText stays "sword,bad" until explicit overwrite.
    expect(conflicted.drafts.get("tables/weapons.csv")).toEqual({
      text: "id,damage\nsword,25\n",
      expectedText: "id,damage\nsword,bad\n",
    });

    // Discarding the local draft resolves conflict state cleanly.
    const reverted = discardRepairDraft(conflicted, "tables/weapons.csv");
    expect(reverted.drafts.size).toBe(0);
    expect(reverted.phase).toEqual({ kind: "ready" });
  });

  test("captures redirectUrl when save recovers the workbench", () => {
    let model = applyRefreshedRepairState(INITIAL_REPAIR_MODEL, BASE_STATE);
    model = updateRepairDraft(model, "tables/weapons.csv", "id,damage\nsword,10\n");
    const payload = buildRepairSavePayload(model);
    const recovered = applyRepairSaveResponse(model, payload, {
      recovered: true,
      redirectUrl: "http://127.0.0.1:4321/#new-token",
      state: { active: false, reason: "", files: [] },
    });
    expect(recovered.phase).toEqual({
      kind: "recovered",
      redirectUrl: "http://127.0.0.1:4321/#new-token",
    });
  });

  test("preserves all drafts without auto-navigating on cross-tab alreadyRecovered 409", () => {
    let model = applyRefreshedRepairState(INITIAL_REPAIR_MODEL, BASE_STATE);
    model = updateRepairDraft(model, "tables/weapons.csv", "id,damage\nsword,88\n");
    const payload = buildRepairSavePayload(model);

    const already = applyRepairSaveResponse(model, payload, {
      recovered: false,
      alreadyRecovered: true,
      redirectUrl: "http://127.0.0.1:4321/#workbench-token",
      error: "workbench already recovered in another tab",
      state: { active: false, reason: "", files: [] },
    });

    expect(already.phase).toEqual({
      kind: "alreadyRecovered",
      redirectUrl: "http://127.0.0.1:4321/#workbench-token",
      message: "workbench already recovered in another tab",
    });
    // Local unwritten draft is strictly preserved (never wiped!).
    expect(already.drafts.get("tables/weapons.csv")).toEqual({
      text: "id,damage\nsword,88\n",
      expectedText: "id,damage\nsword,bad\n",
    });
    // Server state remains visible when response.state.files is empty so user can still inspect/copy drafts.
    expect(already.serverState?.files.length).toBe(3);
  });

  test("refreshes persisted baselines and clears saved drafts on HTTP 500 saved:true initial build failure", () => {
    let model = applyRefreshedRepairState(INITIAL_REPAIR_MODEL, BASE_STATE);
    model = updateRepairDraft(model, "tables/weapons.csv", "id,damage\nsword,10\n");
    const payload = buildRepairSavePayload(model);

    const buildFailed = applyRepairSaveResponse(model, payload, {
      recovered: false,
      saved: true,
      error: "src/main.ts failed to compile",
      state: {
        active: true,
        reason: "src/main.ts failed to compile",
        files: [
          {
            path: "tables/weapons.csv",
            kind: "table",
            text: "id,damage\nsword,10\n",
            version: "v2",
          },
          BASE_STATE.files[1]!,
          BASE_STATE.files[2]!,
        ],
      },
    });

    expect(buildFailed.phase).toEqual({
      kind: "error",
      message: "src/main.ts failed to compile",
    });
    // Persisted draft was cleared and serverState baseline refreshed to "sword,10".
    expect(buildFailed.drafts.has("tables/weapons.csv")).toBe(false);
    expect(buildFailed.serverState?.files[0]?.text).toBe("id,damage\nsword,10\n");
    // Retrying save after fixing src/main.ts uses the refreshed disk baseline (no false 409!).
    expect(buildRepairSavePayload(buildFailed)).toEqual([
      {
        path: "tables/weapons.csv",
        text: "id,damage\nsword,10\n",
        expectedText: "id,damage\nsword,10\n",
      },
    ]);
  });

  test("preserves uncommitted draft without auto-redirect when GET refresh receives alreadyRecovered", () => {
    let model = applyRefreshedRepairState(INITIAL_REPAIR_MODEL, BASE_STATE);
    model = updateRepairDraft(model, "tables/weapons.csv", "id,damage\nsword,77\n");

    const refreshed = applyRefreshedRepairState(model, {
      active: false,
      alreadyRecovered: true,
      redirectUrl: "http://127.0.0.1:4321/#new-session",
      reason: "Workbench recovered in another tab",
      files: [],
    });

    // Must converge to alreadyRecovered (NOT recovered / auto-redirect) and keep the 1 unwritten draft.
    expect(refreshed.phase).toEqual({
      kind: "alreadyRecovered",
      redirectUrl: "http://127.0.0.1:4321/#new-session",
      message: "Workbench recovered in another tab",
    });
    expect(refreshed.drafts.size).toBe(1);
    expect(refreshed.drafts.get("tables/weapons.csv")).toEqual({
      text: "id,damage\nsword,77\n",
      expectedText: "id,damage\nsword,bad\n",
    });
    expect(refreshed.serverState?.files.length).toBe(3);

    // Terminal invariant: once alreadyRecovered, late loading / refresh / port-closed error never overwrites it.
    expect(beginRepairLoading(refreshed)).toBe(refreshed);
    expect(applyRefreshedRepairState(refreshed, BASE_STATE)).toBe(refreshed);
    expect(applyRepairLoadError(refreshed, "TypeError: fetch failed (old port closed)")).toBe(
      refreshed,
    );
  });
});
