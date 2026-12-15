import { WfcFiles, type WfcDef } from "@takten/procgen/tilemap";
import { Effect, Layer } from "effect";

import { definePlugin, EditorServiceKey, t } from "../../client/api";
import { tileLayers } from "../tilemap/model";
import { wfcActions } from "./actions";
import { Generator } from "./generator";
import { KeptRows } from "./keptRows";
import { PANEL, RULES_SUFFIX, TOOL } from "./model";
import { panel } from "./panel";
import { rulesView } from "./rulesView";
import { wfcCapabilities } from "./sampleModel";
import { wfcTool } from "./tool";
import { MODES, toolOptions } from "./toolOptions";

const ICON = {
  path: "M2.5 2.5h4v4h-4zM9.5 2.5h4v4h-4zM2.5 9.5h4v4h-4zM11.5 8.8v5.4M8.8 11.5h5.4",
};

/** What the history calls a change to a rule file. */
const FIELDS: Readonly<Record<string, string>> = {
  model: t.wfc.model,
  size: t.wfc.size,
  periodic: t.wfc.periodic,
  turn: t.wfc.turn,
  mirror: t.wfc.mirror,
  terrains: t.wfc.terrains,
  samples: t.wfc.samples,
  names: t.wfc.name,
  weights: t.wfc.weight,
  symmetric: t.wfc.symmetric,
  edges: t.wfc.edges,
  onlyAtEdges: t.wfc.onlyAtEdges,
  constraints: t.wfc.constraints,
};

/** Fills parts of a tile layer by the rules of a `*.wfc.json` file. The work is done by `@takten/procgen`. */
export const wfcPlugin = definePlugin({
  name: "editor-wfc",
  requires: [EditorServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const editor = yield* EditorServiceKey;
        const owner = "editor-wfc";
        const capabilities = wfcCapabilities(editor.project);
        if (!capabilities.enabled) return;
        const words = t.wfc;
        const generator = new Generator(editor);
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const check = () => generator.check();
            return [editor.connection, editor.ui, editor.running].map((store) =>
              store.subscribe(check),
            );
          }),
          (stops) =>
            Effect.sync(() => {
              for (const stop of stops) stop();
              generator.discard();
            }),
        );
        const kept = new KeptRows(editor);
        yield* Effect.acquireRelease(
          Effect.sync(() => kept.follow()),
          (stop) => Effect.sync(stop),
        );
        yield* editor.viewportTool(
          {
            id: TOOL,
            title: words.tool,
            icon: ICON,
            shortcut: "N",
            when: "TileLayer",
            options: toolOptions(generator),
            create: wfcTool(editor, generator),
          },
          owner,
        );
        for (const { id, shortcut } of MODES) {
          yield* editor.action(
            {
              id: `wfc.${id}`,
              title: words.mode[id],
              shortcut,
              tool: TOOL,
              ...(id === "why" && {
                blocked: () => (generator.explainable ? null : words.nothingMade),
              }),
              run: () => generator.setMode(id),
            },
            owner,
          );
        }
        const actions = wfcActions(generator, { tool: TOOL, canApply: capabilities.canApply });
        yield* editor.action(actions.generate, owner);
        if (actions.apply) yield* editor.action(actions.apply, owner);
        yield* editor.action(
          {
            id: "wfc.discard",
            title: words.discard,
            shortcut: "Escape",
            tool: TOOL,
            hidden: true,
            run() {
              const { asked, sampleDraft, run } = generator.store.state;
              if (editor.view.state.current?.cancelGesture()) return;
              if (asked) generator.closeAnswer();
              else if (sampleDraft !== null) generator.sample(false);
              else if (run) generator.discard();
              else if (generator.isPart) generator.change({ region: null });
              else editor.select([]);
            },
          },
          owner,
        );
        if (capabilities.hasRulesKind) {
          yield* editor.fileKind(
            {
              files: RULES_SUFFIX,
              title: words.file,
              icon: ICON,
              view: rulesView(kept, generator),
            },
            owner,
          );
          yield* editor.dataFiles(
            {
              suffix: RULES_SUFFIX,
              valueName: ([key = ""]) => ({
                title: FIELDS[key] ?? words.rules,
                textOf: (value) =>
                  (words.models as Readonly<Record<string, string>>)[value] ?? value,
              }),
              apply: (app, path, content) =>
                app.tryGet(WfcFiles)?.replaceRules(path, content as unknown as WfcDef),
            },
            owner,
          );
        }
        yield* editor.panel(
          {
            id: PANEL,
            title: words.tool,
            icon: ICON,
            area: "bottom",
            order: 11,
            // Without a selection it offers the layers of the scene, but only once it is opened.
            when: () =>
              editor.selected.length > 0
                ? editor.selected.every(({ components }) => "TileLayer" in components)
                : tileLayers(editor).length > 0,
            empty: () => editor.selected.length === 0,
            ownScroll: true,
            render: panel(generator, actions),
          },
          owner,
        );
      }),
    ),
});
