import { Assets, resolveFileAsset } from "@takten/assets";
import type { DataSet } from "@takten/commands";
import type { App } from "@takten/core";
import type { ResolveAsset, ResolvedDocument } from "@takten/scene";
import { tablesPlugin, type MainTableSnapshot } from "@takten/tables";
import { pinText } from "@takten/text";

import type { ContentMeta, EditorContentSnapshot } from "../../contentTypes";
import type { EditableProject } from "../../project";
import { buildLiveMainTableState, type LiveMainTableState } from "../contentSnapshot";
import { flagsForFile, isViewportVisible, previewComponent } from "../tree";

/** Keep real handles for excluded models and start their I/O when any occurrence needs them. */
export function editModelRequests(
  document: ResolvedDocument,
  resolve: ResolveAsset,
  waiting: Set<string>,
): ResolveAsset {
  const { file, entities } = document;
  const isolated = flagsForFile(file).solo?.kind === "group";
  if (!isolated && !waiting.size) return resolve;
  const demand = new Map<string, boolean>();
  for (const part of entities.values()) {
    const model = previewComponent(part, "Model3D");
    if (!model) continue;
    const visible = isViewportVisible(file, document, part.id);
    // The renderer requests the exact level itself when a coarse model is present.
    const base = previewComponent(part, "VisibilityRange3D")?.base;
    for (const path of [base || model.source, model.skin]) {
      if (typeof path === "string" && path && !demand.get(path)) demand.set(path, visible);
    }
  }
  for (const path of waiting) {
    const needed = demand.get(path);
    if (needed) resolve("model3d", path);
    if (needed !== false) waiting.delete(path);
  }
  return (kind, path, deferred) => {
    if (kind === "model3d" && !deferred && demand.get(path) === false) {
      waiting.add(path);
      return resolve(kind, path, true);
    }
    return resolve(kind, path, deferred);
  };
}

export interface EditorLiveTablesSource {
  readonly contentSnapshot?: { readonly state: EditorContentSnapshot };
  readonly contentMeta?: { readonly state: ContentMeta };
  readonly connection?: { readonly state: { readonly data?: DataSet } };
}

/** Resolves asset references for scenes opened inside an editor app. */
export function assetResolver({ game }: EditableProject, app: App): ResolveAsset {
  const custom = game.resolveAsset?.(app);
  return (kind, path, deferred) => {
    if (kind === "string") return pinText(app.world, path);
    return custom
      ? custom(kind, path, deferred)
      : resolveFileAsset(app.get(Assets), kind, path, deferred);
  };
}

/** Creates a live-reloading `tablesPlugin` memoized by `(snapshot, meta, connection.data)` identity. */
export function createEditorLiveTablesPlugin(editor: EditorLiveTablesSource) {
  let cachedSnapshot: EditorContentSnapshot | null = null;
  let cachedMeta: ContentMeta | null = null;
  let cachedData: DataSet | null = null;
  let cachedLive: LiveMainTableState = {
    mainTables: editor.contentSnapshot?.state.mainTables ?? {},
    mainOrder: {},
  };
  const resolveLiveState = (): LiveMainTableState => {
    const snapshot = editor.contentSnapshot?.state;
    const meta = editor.contentMeta?.state;
    const liveData = editor.connection?.state.data;
    if (!snapshot || !meta || !liveData) return cachedLive;
    if (snapshot === cachedSnapshot && meta === cachedMeta && liveData === cachedData) {
      return cachedLive;
    }
    cachedSnapshot = snapshot;
    cachedMeta = meta;
    cachedData = liveData;
    cachedLive = buildLiveMainTableState(
      snapshot.mainTables,
      meta,
      liveData,
      snapshot.runtimeTables,
    );
    return cachedLive;
  };
  return tablesPlugin({
    mainData: (): MainTableSnapshot => resolveLiveState().mainTables,
    mainOrder: (): Readonly<Record<string, readonly string[]>> => resolveLiveState().mainOrder,
    liveEdit: true,
  });
}
