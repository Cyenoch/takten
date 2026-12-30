import { Paths, type PathDef } from "@takten/path";
import { Effect, Layer } from "effect";

import { definePlugin, EditorServiceKey, t } from "../../client/api";
import { TerrainControl, PathInspector } from "./profile";
import { terrainOutline, terrainCollision, terrainPreview } from "./preview";
import { pathExtras, pathHandles, pathOutline } from "./handles";
import {
  asDataRoot,
  describePathChange,
  isPathDef,
  NEW_PATH,
  TERRAIN_TEMPLATES,
  PATH_SUFFIX,
  pathValueName,
} from "./model";
import {
  cancelDraft,
  canCommitDraft,
  commitDraft,
  createDrawState,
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
        const tools = [
          {
            component: "PathFollow",
            id: "path",
            title: t.paths.draw,
            shortcut: "P",
            state: createDrawState("PathFollow"),
          },
          {
            component: "PathTerrain2D",
            id: "terrainPath",
            title: t.paths.drawTerrain,
            shortcut: "Shift+P",
            state: createDrawState("PathTerrain2D"),
          },
        ] as const;
        const supportsTerrain = editor.registry.get("PathTerrain2D") !== undefined;

        yield* editor.fileKind(
          {
            files: PATH_SUFFIX,
            asset: "path",
            title: t.paths.title,
            icon: "path",
            create: {
              path: editor.assetFileOf("paths/path"),
              templates: [
                { title: t.files.empty, document: asDataRoot(NEW_PATH) },
                ...(supportsTerrain
                  ? (["hill", "road", "bank"] as const).map((kind) => ({
                      title: t.paths[kind],
                      document: asDataRoot(TERRAIN_TEMPLATES[kind]),
                    }))
                  : []),
              ],
            },
            place: (path, data) =>
              supportsTerrain && isPathDef(data) && data.terrain
                ? [{ preset: "path/terrain", components: { PathTerrain2D: { path } } }]
                : [{ preset: "path/follower", components: { PathFollow: { path } } }],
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
              for (const tool of tools)
                if (tool.state.state.file === editor.assetFileOf(path))
                  cancelDraft(editor, tool.state);
            },
          },
          owner,
        );

        yield* editor.entityOutline(pathOutline, owner);
        yield* editor.entityIcon({ component: "PathTerrain2D", icon: "path" }, owner);
        yield* editor.entityOutline(terrainOutline, owner);
        yield* editor.entityOutline(terrainCollision, owner);
        yield* editor.viewportHandles(terrainPreview, owner);
        yield* editor.fieldControl(
          {
            fits: (component, fields) => component === "PathTerrain2D" && fields.includes("path"),
            render: TerrainControl,
          },
          owner,
        );
        yield* editor.documentInspector(
          {
            id: "paths.profile",
            title: t.paths.terrain,
            matches: (file, editor, folder) =>
              !folder &&
              file.endsWith(PATH_SUFFIX) &&
              isPathDef(editor.connection.state.data.get(file)),
            render: PathInspector,
          },
          owner,
        );
        yield* editor.viewportHandles(pathExtras, owner);

        for (const { component, id, title, shortcut, state: drawState } of tools) {
          yield* editor.viewportHandles(pathHandles(component), owner);
          yield* editor.viewportTool(
            {
              id,
              title,
              icon: "path",
              shortcut,
              when: component,
              options: pathToolOptions(drawState),
              create: pathTool(drawState),
            },
            owner,
          );

          yield* editor.action(
            {
              id: `${id}s.finish`,
              title: t.paths.finish,
              shortcut: "Enter",
              tool: id,
              blocked: () => (canCommitDraft(editor, drawState) ? null : t.blocked.tool),
              run: () => void commitDraft(editor, drawState),
            },
            owner,
          );

          yield* editor.action(
            {
              id: `${id}s.undoPoint`,
              title: t.paths.undoPoint,
              shortcut: "Backspace",
              tool: id,
              hidden: true,
              blocked: () => (drawState.state.points.length > 0 ? null : t.blocked.tool),
              run: () => drawState.set({ points: drawState.state.points.slice(0, -1) }),
            },
            owner,
          );

          yield* editor.action(
            {
              id: `${id}s.cancel`,
              title: t.paths.cancel,
              shortcut: "Escape",
              tool: id,
              hidden: true,
              run() {
                if (!editor.view.state.current?.cancelGesture()) cancelDraft(editor, drawState);
              },
            },
            owner,
          );
        }

        // Only an empty template starts drawing. Terrain templates are immediately editable.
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
              const data = state.data.get(file);
              if (!isPathDef(data) || data.terrain) return;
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
              const [follower] = tools;
              follower.state.set({ mode: "replace", points: [], closed: false, file });
              editor.viewport.set({ tool: follower.id });
              editor.view.state.current?.focus();
            }),
          ),
          (stop) => Effect.sync(stop),
        );
      }),
    ),
});
