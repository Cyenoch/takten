import { Animations, AnimationStateMachine, TIMELINE_SUFFIX } from "@takten/animation";
import {
  compileClip,
  compileTimelineData,
  compileMachine,
  machineClipRefs,
  compileSkin,
  compileSkinSet,
  normalizeClip,
  type ClipDoc,
} from "@takten/animation/documents";
import { withoutUnknownSequences } from "@takten/animation/editing";
import { Assets } from "@takten/assets";
import type { App } from "@takten/core";
import { DocumentError, isObject } from "@takten/scene";
import { Effect, Layer } from "effect";
import { createElement } from "react";

import {
  definePlugin,
  EditorServiceKey,
  PlayServiceKey,
  t,
  type DataFiles,
  type ItemName,
} from "../../client/api";
import { sequenceWords } from "../../client/messages/sequence";
import { newSequence } from "./sequenceEditing";
import { SequenceView } from "./sequenceView";
import { ClipEditing, openModelInAnimationEditing } from "./editing";
import { Button } from "../../ui";
import { fieldKey } from "./fieldKey";
import { clipValueName, describeClip } from "./names";
import { AnimationWorkspace } from "./actionView";
import { MotionFile } from "./panel";
import { BindingView, newSkin } from "./bindingView";
import { clipProblems } from "./model";

type Content = Parameters<DataFiles["apply"]>[2];

/** Hands clips, state machines, skins and skin sets to the game, which otherwise loads what the build makes of them. */
export const animationPlugin = definePlugin({
  name: "editor-animation",
  requires: [EditorServiceKey, PlayServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const editor = yield* EditorServiceKey;
        const play = yield* PlayServiceKey;
        const owner = "editor-animation";
        const editing = new ClipEditing(editor, () => !!play.state.state.run?.trial);
        yield* Effect.acquireRelease(
          Effect.sync(() => editing.follow()),
          (stop) => Effect.sync(stop),
        );
        yield* editor.panel(
          {
            id: "animation",
            title: t.animation.title,
            icon: "animation",
            area: "bottom",
            order: 12,
            ownScroll: true,
            when: () =>
              !!editor.project.actionTrials?.length ||
              editing.model.state.source !== null ||
              editing.target !== null,
            render: () => createElement(AnimationWorkspace, { editing, play }),
          },
          owner,
        );
        yield* editor.fieldControl(fieldKey(editing), owner);
        const placement = () => {
          if (editor.selected.length !== 1 || editor.running.state.resolved) return null;
          const source = editor.selected[0]?.components["Model3D"]?.["source"];
          return typeof source === "string" && source ? source : null;
        };
        yield* editor.action(
          {
            id: "animation.animateModel",
            title: "Animate",
            menu: "entity",
            icon: "animation",
            keywords: "model skeleton pose rig",
            blocked: () => (placement() ? null : "Select a 3D model"),
            run: () => {
              const source = placement();
              if (source) openModelInAnimationEditing(editor, source);
            },
          },
          owner,
        );
        yield* editor.documentInspector(
          {
            id: "animation.model",
            matches: (file, host, folder) =>
              !folder && host.kindOf(file)?.asset === "model3d" && host.assetPathOf(file) !== null,
            render: ({ file }) =>
              createElement(Button, {
                icon: "animation",
                children: "Animate",
                onClick: () => openModelInAnimationEditing(editor, editor.assetPathOf(file)!),
              }),
          },
          owner,
        );
        yield* editor.fileKind(
          {
            files: ".motion3d.json",
            title: "Model motion",
            icon: "animation",
            view: ({ file }) => createElement(MotionFile, { file, editing }),
          },
          owner,
        );
        const schema = { registry: editor.registry, events: editor.project.animationEvents };
        const machineOf = (name: string) =>
          editor.connection.state.data.get(editor.assetFileOf(name)) as never;
        const files = (
          suffix: string,
          put: (
            app: App,
            path: string,
            content: never,
            options?: { readonly forEdit?: boolean },
          ) => void,
        ): DataFiles => ({
          suffix,
          compiled: true,
          apply: (app, path, content: Content, options) => {
            // The project can have clips without the plugin that plays them.
            if (app.tryGet(Animations)) put(app, path, content as never, options);
          },
        });
        if (editor.project.dataKinds.some((kind) => kind.suffix === TIMELINE_SUFFIX)) {
          yield* editor.fileKind(
            {
              files: TIMELINE_SUFFIX,
              asset: "timeline",
              title: sequenceWords.title,
              icon: "camera",
              matches(file) {
                const doc = editor.connection.state.data.get(file);
                return isObject(doc) && isObject(doc["spatial"]);
              },
              view: SequenceView,
              create: {
                path: editor.assetFileOf("sequences/sequence"),
                templates: [
                  {
                    title: sequenceWords.newFile,
                    get document() {
                      const target = editor.project.startTarget ?? editor.project.startScene;
                      const rate = Math.round(
                        1 / (editor.view.state.current?.app.stepDt ?? 1 / 60),
                      );
                      return newSequence(
                        target,
                        rate,
                      ) as unknown as import("@takten/commands").DataRoot;
                    },
                  },
                ],
              },
            },
            owner,
          );
          yield* editor.dataFiles(
            files(TIMELINE_SUFFIX, (app, path, content) => {
              app.get(Animations).replaceTimeline(path, compileTimelineData(content, path));
            }),
            owner,
          );
        }
        const { titles } = t.animation;
        yield* editor.fileKind(
          {
            files: ".clip.json",
            asset: "animation",
            title: titles.clip,
            icon: "animation",
          },
          owner,
        );
        yield* editor.fileKind(
          {
            files: ".machine.json",
            asset: "stateMachine",
            title: titles.machine,
            icon: { path: "M2.5 3h4v4h-4zM9.5 9h4v4h-4zM6.5 5h5v4M9.8 7.4 11.5 9l1.7-1.6" },
          },
          owner,
        );
        yield* editor.fileKind(
          {
            files: ".skin.json",
            asset: "skin",
            title: titles.skin,
            view: BindingView,
            create: {
              path: editor.assetFileOf("characters/arm"),
              templates: [
                {
                  title: "Arm skin",
                  document: newSkin as unknown as import("@takten/commands").DataRoot,
                },
              ],
            },
            icon: "skinnedMesh",
          },
          owner,
        );
        yield* editor.fileKind(
          {
            files: ".skinset.json",
            asset: "skinSet",
            title: titles.skinSet,
            icon: "skinnedMesh",
          },
          owner,
        );
        yield* editor.dataFiles(
          {
            ...files(".clip.json", (app, path, content: ClipDoc, options) => {
              // AppDataFiles installs model bindings together with the resolved model generation.
              if (content.model) {
                normalizeClip(content, path, schema);
                return;
              }
              const compiled = compileClip(content, path, schema);
              const assets = app.get(Assets);
              const clip = options?.forEdit
                ? withoutUnknownSequences(compiled, (name) => assets.hasSequence(name))
                : compiled;
              app.get(Animations).replaceClip(path, clip);
            }),
            valueName: (path) => clipValueName(editor.registry, path),
            describe: (commands) => describeClip(editor.registry, commands),
            problems: (file, content, app) => clipProblems(file, content as ClipDoc, schema, app),
          },
          owner,
        );
        yield* editor.dataFiles(
          files(".machine.json", (app, path, content, options) => {
            const compiled = compileMachine(content, path, machineOf);
            if (
              options?.forEdit &&
              machineClipRefs(compiled).some(
                (ref) =>
                  typeof ref !== "string" ||
                  (editor.connection.state.data.get(editor.assetFileOf(ref)) as ClipDoc | undefined)
                    ?.model,
              )
            )
              return;
            app.get(Animations).replaceMachine(path, compiled);
          }),
          owner,
        );
        const namesIn = (path: string): readonly ItemName[] | null => {
          const content = machineOf(path);
          if (!content) return null;
          try {
            const { parameters = {} } = compileMachine(content, path, machineOf);
            // The world has them in this order.
            return Object.keys(parameters)
              .sort()
              .map((title) => ({ title, isSwitch: typeof parameters[title] !== "number" }));
          } catch (error) {
            // A machine inside of it was deleted. The game goes on with the one it has.
            if (error instanceof DocumentError) return null;
            throw error;
          }
        };
        /** Asked for every frame of a running game. */
        let known: {
          readonly data: unknown;
          readonly byPath: Map<string, readonly ItemName[] | null>;
        };
        const parametersOf = (path: string): readonly ItemName[] | null => {
          const { data } = editor.connection.state;
          if (known?.data !== data) known = { data, byPath: new Map() };
          let names = known.byPath.get(path);
          if (names !== undefined) return names;
          names = namesIn(path);
          known.byPath.set(path, names);
          return names;
        };
        yield* editor.listItems(
          {
            component: AnimationStateMachine.name,
            field: "parameters",
            names(components) {
              const path = components[AnimationStateMachine.name]?.["machine"];
              if (typeof path !== "string" || path === "") return null;
              return parametersOf(path);
            },
          },
          owner,
        );
        yield* editor.dataFiles(
          files(".skin.json", (app, path, content) => {
            app.get(Animations).replaceSkin(path, compileSkin(content, path));
          }),
          owner,
        );
        yield* editor.dataFiles(
          files(".skinset.json", (app, path, content) => {
            app.get(Animations).replaceSkinSet(path, compileSkinSet(content, path));
          }),
          owner,
        );
      }),
    ),
});
