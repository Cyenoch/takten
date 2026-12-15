import { Paths, type PathDef } from "@takten/path";
import { Effect, Layer } from "effect";

import { definePlugin, EditorServiceKey, t } from "../../client/api";
import { pathExtras, pathHandles, pathOutline } from "./handles";
import { describePathChange, NEW_PATH, PATH_SUFFIX, pathValueName } from "./model";
import {
  cancelDraft,
  canCommitDraft,
  commitDraft,
  createDrawState,
  PATH_TOOL_ID,
  pathTool,
  pathToolOptions,
} from "./tool";

/** Drawing and editing `.path.json` curves on the canvas, and hot-swapping them into the view and running game. */
export const pathsPlugin = definePlugin({
  name: "editor-paths",
  requires: [EditorServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const editor = yield* EditorServiceKey;
        const owner = "editor-paths";
        const drawState = createDrawState();

        yield* editor.fileKind(
          {
            files: PATH_SUFFIX,
            asset: "path",
            title: t.paths.title,
            icon: "path",
            create: {
              path: editor.assetFileOf("paths/path"),
              templates: [{ title: t.files.empty, document: NEW_PATH as never }],
            },
            place: (path) => [{ preset: "path/follower", components: { PathFollow: { path } } }],
          },
          owner,
        );

        yield* editor.dataFiles(
          {
            suffix: PATH_SUFFIX,
            valueName: pathValueName,
            describe: describePathChange,
            apply(app, path, content) {
              // The project can have path files without pathPlugin.
              app.tryGet(Paths)?.replacePath(path, content as unknown as PathDef);
            },
            remove(app, path) {
              app.tryGet(Paths)?.removePath(path);
              if (drawState.state.file === editor.assetFileOf(path)) {
                cancelDraft(editor, drawState);
              }
            },
          },
          owner,
        );

        yield* editor.entityOutline(pathOutline, owner);
        yield* editor.viewportHandles(pathHandles, owner);
        yield* editor.viewportHandles(pathExtras, owner);

        yield* editor.viewportTool(
          {
            id: PATH_TOOL_ID,
            title: t.paths.draw,
            icon: "path",
            shortcut: "P",
            when: "PathFollow",
            options: pathToolOptions(drawState),
            create: pathTool(drawState),
          },
          owner,
        );

        yield* editor.action(
          {
            id: "paths.finish",
            title: t.paths.finish,
            shortcut: "Enter",
            tool: PATH_TOOL_ID,
            blocked: () => (canCommitDraft(editor, drawState) ? null : t.blocked.tool),
            run: () => void commitDraft(editor, drawState),
          },
          owner,
        );

        yield* editor.action(
          {
            id: "paths.undoPoint",
            title: t.paths.undoPoint,
            shortcut: "Backspace",
            tool: PATH_TOOL_ID,
            hidden: true,
            blocked: () => (drawState.state.points.length > 0 ? null : t.blocked.tool),
            run: () => drawState.set({ points: drawState.state.points.slice(0, -1) }),
          },
          owner,
        );

        yield* editor.action(
          {
            id: "paths.cancel",
            title: t.paths.cancel,
            shortcut: "Escape",
            tool: PATH_TOOL_ID,
            hidden: true,
            run() {
              if (!editor.view.state.current?.cancelGesture()) cancelDraft(editor, drawState);
            },
          },
          owner,
        );

        // When a person presses "New" in the PathFollow.path field, enter drawing mode immediately so 4 clicks draw it.
        let initialized = editor.connection.state.source !== null;
        let lastStepId = Math.max(0, ...editor.connection.state.history.map((item) => item.id));
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            editor.connection.subscribe(() => {
              const { state } = editor.connection;
              if (!initialized) {
                if (state.source === null) return;
                initialized = true;
                lastStepId = Math.max(0, ...state.history.map((item) => item.id));
                return;
              }
              const newest = state.history.at(-1);
              if (!newest || newest.id <= lastStepId) return;
              lastStepId = newest.id;
              if (!newest.applied || newest.label !== "component.set") return;
              const write = newest.commands.find(
                ({ name, input }) =>
                  name === "document.write" &&
                  typeof (input as { readonly file?: unknown }).file === "string" &&
                  (input as { readonly file: string }).file.endsWith(PATH_SUFFIX),
              );
              if (!write) return;
              const file = (write.input as { readonly file: string }).file;
              const assetPath = editor.assetPathOf(file);
              if (assetPath === null) return;
              const [selectedId, ...others] = editor.ui.state.selection;
              if (selectedId === undefined || others.length > 0) return;
              const assigned = newest.commands.some(({ name, input }) => {
                if (name !== "component.set") return false;
                const fields = (input as { readonly fields?: Record<string, unknown> }).fields;
                const entity = (input as { readonly entity?: unknown }).entity;
                const component = (input as { readonly component?: unknown }).component;
                return (
                  component === "PathFollow" &&
                  entity === selectedId &&
                  fields?.["path"] === assetPath
                );
              });
              if (!assigned) return;
              drawState.set({ mode: "replace", points: [], closed: false, file });
              editor.viewport.set({ tool: PATH_TOOL_ID });
              editor.view.state.current?.focus();
            }),
          ),
          (stop) => Effect.sync(stop),
        );
      }),
    ),
});
