import type { SpatialSequenceDoc } from "@takten/animation";
import { validateSpatialSequence } from "@takten/animation/documents";
import { Assets } from "@takten/assets";
import { createReproServices } from "@takten/build/reproduction";
import { createGameApp, MOVIE_DEFAULTS, settlePicture } from "@takten/build/runtime";
import { CurrentApp, FRAME_ORDER, type App, type Plugin } from "@takten/core";
import { logPlugin } from "@takten/log";
import { createSandboxFileStore, Platform, wrapPlatformWithSandbox } from "@takten/platform";
import { Effect, Layer } from "effect";

import { freezeRunDataSnapshot } from "../contentSnapshot";
import type { EditorService } from "../editor";
import { createPlatform } from "../platform";
import { collisionOptions, prepareProjectDocuments } from "../projectDocuments";
import { closeEditorScope, openScopedEditor, runEditorPromise } from "../runtime";
import { playInput } from "./playInput";
import { buildPlaySubpackageWiring, createPlaySubpackageDataFiles } from "./run";
import { savesPlugin } from "./sandboxDeps";
import { SequenceRun } from "./sequenceRun";

import { observePicture, type SequencePicture } from "./sequencePicture";

export interface SequencePreview {
  seek(doc: SpatialSequenceDoc, step: number): void;
  play(): void;
  pause(): void;
  dispose(): void;
}

interface PreviewEvents {
  sources(urls: Readonly<Record<string, string>>): void;
  picture(frame: SequencePicture, playing: boolean): void;
  error(cause: unknown): void;
}

export async function openSequencePreview(
  editor: EditorService,
  container: HTMLElement,
  file: string,
  events: PreviewEvents,
  signal: AbortSignal,
): Promise<SequencePreview> {
  const input = await playInput(editor, { signal });
  signal.throwIfAborted();
  events.sources(input.assetUrls);
  const { project } = editor;
  const doc = validateSpatialSequence(input.data.get(file), file);
  const path = editor.assetPathOf(file);
  if (path === null) throw new Error(file + ": expected a sequence in the assets directory");
  const { registry } = input;
  const compiled = prepareProjectDocuments({ project, registry }, input.documents);
  const frozen = freezeRunDataSnapshot(input.snapshot);
  const wiring = buildPlaySubpackageWiring(frozen, compiled.documents, project.codeLoaders);
  return openScopedEditor(
    (scope) =>
      Effect.gen(function* () {
        const base = yield* createPlatform(container, input.assets, project.generatedFiles, {
          ...wiring.platformOptions,
          codeHash: project.codeHash,
          assetUrls: input.assetUrls,
          dataFiles: { ...wiring.platformOptions.dataFiles, ...input.animations },
          inputEnabled: () => false,
        });
        let current: App | undefined;
        const services = createReproServices(undefined, () => current?.stepIndex ?? 0);
        const sandbox = wrapPlatformWithSandbox(base, {
          ...services,
          fileStore: createSandboxFileStore(),
        });
        const { platform, plugin } = createPlaySubpackageDataFiles(
          editor,
          sandbox.platform,
          frozen.assetSubpackages,
          input,
        );
        let picture: SequencePicture | undefined;
        const inspecting: Plugin = {
          name: "editor.sequence",
          build(b) {
            b.layer(
              Layer.effectDiscard(
                Effect.gen(function* () {
                  const app = yield* CurrentApp;
                  current = app;
                  app.setExecutionPhase("scrub_resim");
                  app.onDispose(app.sandbox.register(sandbox.storage));
                  app.onDispose(app.sandbox.register(sandbox.fileStore));
                  app.onDispose(app.sandbox.register(sandbox.clipboard));
                  app.onDispose(app.sandbox.register(services.participant));
                }),
              ),
            );
            b.startup((app) => app.onDispose(app.pinSceneAssets()));
            b.presentationFrame(
              "editor.sequence",
              (app) =>
                observePicture(app, path, (next) => {
                  picture = next;
                }),
              FRAME_ORDER.draw - 1,
            );
          },
        };
        const { app } = yield* createGameApp(project.game, {
          app: {
            ...collisionOptions(project, registry),
            seed: MOVIE_DEFAULTS.seed,
            defaultPlugins: [savesPlugin({ sandbox: true })],
          },
          plugins: [logPlugin, plugin, inspecting],
          documents: wiring.playDocuments,
          validateBuilder: compiled.validateBuilder,
          ...(compiled.navigation3D && { navigation3D: compiled.navigation3D }),
          ...(wiring.scenesInSubpackages && { scenesInSubpackages: wiring.scenesInSubpackages }),
          startScene: doc.spatial.scene,
          asked: true,
          names: registry.nameLists,
          playedByCode: input.playedByCode,
          ...(input.meta.tables.length || Object.keys(frozen.mainTables).length
            ? { tablesData: frozen.mainTables }
            : {}),
          ...(frozen.sourceLocale !== null &&
            frozen.sourceCatalog !== null && {
              i18nSourceCatalog: { locale: frozen.sourceLocale, catalog: frozen.sourceCatalog },
            }),
        }).pipe(Effect.provideService(Platform, platform));
        const assets = app.get(Assets);
        yield* assets.whenLoaded();
        yield* Effect.promise(() => document.fonts.ready);
        const run = new SequenceRun(app, path, doc);
        let requested = doc;
        let state: "seeking" | "playing" | "paused" | "closed" = "paused";
        let request = 0;
        let start = 0;
        let drawing: AbortController | undefined;
        const schedule = () => {
          if (!request && !drawing && state !== "closed") request = requestAnimationFrame(tick);
        };
        function invalidate() {
          drawing?.abort();
          drawing = undefined;
        }
        function pause() {
          if (state === "closed") return;
          invalidate();
          state = "paused";
          app.setExecutionPhase("paused_idle");
          cancelAnimationFrame(request);
          request = 0;
        }
        function fail(error: unknown) {
          if (state === "closed" || signal.aborted) return;
          pause();
          events.error(error);
        }
        function tick(now: number) {
          request = 0;
          if (state === "closed" || signal.aborted) return;
          try {
            picture = undefined;
            if (state === "seeking") {
              if (!run.advance(10)) return schedule();
            } else if (state === "playing") {
              const steps = Math.min(5, Math.floor((now - start) / (1000 * app.stepDt)));
              if (steps < 1) return schedule();
              run.play(steps);
              start = Math.max(now - 1000 * app.stepDt, start + steps * 1000 * app.stepDt);
            } else run.redraw();
            const job = new AbortController();
            drawing = job;
            const load = () => runEditorPromise(assets.whenLoaded(), job.signal);
            void settlePicture(app, document.fonts, load, () => {
              job.signal.throwIfAborted();
              signal.throwIfAborted();
              picture = undefined;
              run.redraw();
            })
              .then(() => {
                if (job.signal.aborted || signal.aborted) return;
                drawing = undefined;
                if (!picture || picture.step !== app.stepIndex)
                  throw new Error(path + ": no 3D view presented at step " + app.stepIndex);
                if (state !== "playing" || app.stepIndex >= requested.duration - 1) pause();
                events.picture(picture, state === "playing");
                if (state === "playing") schedule();
              })
              .catch((error) => {
                if (!job.signal.aborted) fail(error);
              });
          } catch (error) {
            fail(error);
          }
        }
        const unresize = platform.onResize(() => {
          invalidate();
          schedule();
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            state = "closed";
            invalidate();
            cancelAnimationFrame(request);
            unresize();
            run.dispose();
          }),
        );
        return {
          seek(next: SpatialSequenceDoc, step: number) {
            try {
              invalidate();
              run.replace(next);
              requested = next;
              run.seek(step);
              state = "seeking";
              schedule();
            } catch (error) {
              fail(error);
            }
          },
          play() {
            invalidate();
            start = performance.now();
            state = "playing";
            schedule();
          },
          pause,
          dispose() {
            pause();
            state = "closed";
            closeEditorScope(scope);
          },
        };
      }),
    signal,
  );
}
