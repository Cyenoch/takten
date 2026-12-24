import { Assets, resolveFileAsset } from "@takten/assets";
import type { DataSet } from "@takten/commands";
import type { App } from "@takten/core";
import type { ResolveAsset } from "@takten/scene";
import { tablesPlugin, type MainTableSnapshot } from "@takten/tables";
import { pinText } from "@takten/text";

import type { ContentMeta, EditorContentSnapshot } from "../../contentTypes";
import type { EditableProject } from "../../project";
import { buildLiveMainTableState, type LiveMainTableState } from "../contentSnapshot";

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
