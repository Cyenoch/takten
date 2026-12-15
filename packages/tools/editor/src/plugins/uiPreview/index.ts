import { Effect, Layer, Scope } from "effect";
import { createElement } from "react";

import { definePlugin, EditorServiceKey } from "../../client/api";
import { TsxUiPreviewSession, uiPreviewModeStore, type UiPreviewPresetId } from "./model";
import { UiPreviewPanel, type UiPreviewSessionCreateOptions } from "./panel";
import { registerEditorUiSharedRuntime } from "./sharedRuntime";
import { UiFilesSidebar } from "./sidebar";

const ICON = {
  path: "M2.5 3h11v10h-11zM5 5.5h6M5 8h4M5 10.5h6",
};

const SIDEBAR_ICON = {
  path: "M2.5 3h11v10h-11zM6 3v10M8.5 6h3M8.5 9h3",
};

function isUiTsxFile(file: string): boolean {
  return file.toLowerCase().endsWith(".ui.tsx");
}

/**
 * Center-stage TSX-first UI Preview workspace (`Scene | UI | Code`), left `UI Screens`
 * browser, and `.ui.tsx` view inspector powered by real `@takten/render-pixi` rendering.
 */
export const uiPreviewPlugin = definePlugin({
  name: "editor-ui-preview",
  requires: [EditorServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const editor = yield* EditorServiceKey;
        const owner = "editor-ui-preview";
        const services = yield* Effect.context<never>();
        const runPromise = Effect.runPromiseWith(services);

        yield* Effect.sync(() => registerEditorUiSharedRuntime());
        yield* Effect.acquireRelease(
          Effect.sync(() => uiPreviewModeStore.subscribe(() => editor.workspace?.look())),
          (stop) => Effect.sync(stop),
        );

        const createSession = (
          presetId: UiPreviewPresetId,
          safeAreaEnabled: boolean,
          options?: UiPreviewSessionCreateOptions,
        ) =>
          TsxUiPreviewSession.make(
            runPromise as <A, E>(eff: Effect.Effect<A, E, Scope.Scope>) => Promise<A>,
            {
              presetId,
              safeAreaEnabled,
              editor,
              container: options?.container,
              customSize: options?.customSize,
            },
          );

        yield* editor.panel(
          {
            id: "uiPreview",
            title: "UI Preview",
            icon: ICON,
            area: "center",
            order: 2,
            ownScroll: true,
            render: (props?: { readonly hidden?: boolean }) =>
              createElement(UiPreviewPanel, {
                editor,
                createSession,
                workspaceMode: true,
                hidden: props?.hidden ?? false,
              }),
          },
          owner,
        );

        yield* editor.panel(
          {
            id: "uiFiles",
            title: "UI Screens",
            icon: SIDEBAR_ICON,
            area: "left",
            order: 0.5,
            ownScroll: true,
            when: () => uiPreviewModeStore.state.active,
            empty: () => !uiPreviewModeStore.state.active,
            render: () => createElement(UiFilesSidebar, { editor }),
          },
          owner,
        );

        yield* editor.documentInspector(
          {
            id: "editor.ui-preview-tsx",
            title: "UI Preview",
            target: "view",
            order: 10,
            matches: (file) => isUiTsxFile(file),
            render: ({ file }) =>
              createElement(UiPreviewPanel, {
                editor,
                createSession,
                initialFile: file,
              }),
          },
          owner,
        );
      }),
    ),
});
