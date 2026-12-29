import type { SpatialSequenceDoc } from "@takten/animation";
import { compileTimelineData, validateSpatialSequence } from "@takten/animation/documents";
import { Assets } from "@takten/assets";
import { createReproServices } from "@takten/build/reproduction";
import { createGameApp, MOVIE_DEFAULTS, settlePicture } from "@takten/build/runtime";
import { CurrentApp, FRAME_ORDER, type App, type Plugin } from "@takten/core";
import { logPlugin } from "@takten/log";
import { createSandboxFileStore, Platform, wrapPlatformWithSandbox } from "@takten/platform";
import { Effect, Equal, Layer, type Semaphore } from "effect";

import { freezeRunDataSnapshot } from "../contentSnapshot";
import type { EditorService } from "../editor";
import { sequenceWords } from "../messages/sequence";
import { createPlatform } from "../platform";
import {
  collisionOptions,
  documents as publishedDocuments,
  navigation3D as publishedNavigation,
  onProjectDocumentsPublished,
  prepareProjectDocuments,
} from "../projectDocuments";
import { closeEditorScope, openScopedEditor, runEditorPromise } from "../runtime";
import { playInput } from "./playInput";
import { buildPlaySubpackageWiring, createPlaySubpackageDataFiles } from "./run";
import { savesPlugin } from "./sandboxDeps";
import { SequenceRun, simulationInputs } from "./sequenceRun";

import { observePicture, type SequencePicture } from "./sequencePicture";

export interface SequencePreview {
  seek(doc: SpatialSequenceDoc, step: number): void;
  play(): void;
  pause(): void;
  dispose(): void;
}

interface PreviewEvents {
  opening(keepPicture: boolean): void;
  sources(urls: Readonly<Record<string, string>>): void;
  picture(frame: SequencePicture, playing: boolean, revision: string | undefined): void;
  error(cause: unknown): void;
}

interface Stage {
  readonly container: HTMLElement;
  readonly slot: Semaphore.Semaphore;
}

type Input = Awaited<ReturnType<typeof playInput>>;

/** The active timeline is applied separately. A new asset, scene or linked file needs a fresh App. */
function sceneInputs(input: Input, file: string, path: string) {
  const data = new Map(input.data);
  data.delete(file);
  const { [path]: _, ...animations } = input.animations;
  return {
    data,
    animations,
    documents: input.documents,
    geometry: input.registry.geometry3D?.fingerprint,
    snapshot: input.snapshot,
    meta: input.meta,
    assets: input.assetUrls,
    playedByCode: input.playedByCode,
    modified: input.modified.filter((name) => name !== file),
  };
}

/** Scene compilation and navigation baking are independent of edits to this timeline. */
function prepare(
  { project }: EditorService,
  { registry, documents, snapshot }: Input,
  dependencies: ReturnType<typeof sceneInputs>,
) {
  const compiled = prepareProjectDocuments({ project, registry }, documents);
  const frozen = freezeRunDataSnapshot(snapshot);
  const wiring = buildPlaySubpackageWiring(frozen, compiled.documents, project.codeLoaders);
  return { dependencies, compiled, frozen, wiring };
}

/** Game imports read the page's published catalog, independently of createGameApp's scene input. */
function conflictingDocument(
  module: Input["documentModule"],
  compiled: ReturnType<typeof prepareProjectDocuments>,
): string | undefined {
  if (!module) return;
  // @project/prefabs exposes only the file names and layout lookups.
  for (const file of Object.keys(compiled.documents)) {
    const published = publishedDocuments[file];
    if (
      !published ||
      (module === "documents" && !Equal.equals(published, compiled.documents[file]))
    )
      return file;
  }
  for (const file of Object.keys(publishedDocuments)) {
    if (!Object.hasOwn(compiled.documents, file)) return file;
  }
  if (module === "documents" && !Equal.equals(publishedNavigation, compiled.navigation3D))
    return "@project/documents.navigation3D";
  return undefined;
}

async function capture(
  editor: EditorService,
  file: string,
  signal: AbortSignal,
  previous?: ReturnType<typeof prepare>,
) {
  const path = editor.assetPathOf(file);
  if (path === null) throw new Error(file + ": expected a sequence in the assets directory");
  const input = await playInput(editor, { signal });
  signal.throwIfAborted();
  const raw = input.data.get(file);
  // playInput shares the visual document only if the captured contents match it.
  if (!raw || raw !== editor.connection.state.data.get(file))
    throw new Error(file + ": " + sequenceWords.draftConflict);
  const accepted = validateSpatialSequence(raw, file);
  const dependencies = sceneInputs(input, file, path);
  const prepared =
    previous && Equal.equals(previous.dependencies, dependencies)
      ? previous
      : prepare(editor, input, dependencies);
  const conflict = conflictingDocument(input.documentModule, prepared.compiled);
  if (conflict) throw new Error(conflict + ": " + sequenceWords.documentConflict);
  return { path, input, accepted, prepared };
}

type Capture = Awaited<ReturnType<typeof capture>>;
type Scene = Awaited<ReturnType<typeof openScene>>;
type Active = { kind: "active"; source: Capture; scene: Scene; revision: string | undefined };
type PreviewState =
  | { kind: "capturing"; request: AbortController; previous?: Active }
  | { kind: "opening"; request: AbortController; source: Capture }
  | Active
  | { kind: "idle"; source?: Capture };

export function openSequencePreview(
  editor: EditorService,
  stage: Stage,
  file: string,
  events: PreviewEvents,
  doc: SpatialSequenceDoc,
  step: number,
): SequencePreview {
  let state: PreviewState = { kind: "idle" };

  function suspend() {
    const current = state;
    state = { kind: "idle" };
    if (current.kind === "active") {
      current.scene.pause();
      return current;
    }
    if (current.kind !== "idle") current.request.abort();
    return current.kind === "capturing" ? current.previous : undefined;
  }

  function fail(cause: unknown) {
    const source = state.kind === "capturing" ? undefined : state.source;
    suspend()?.scene.dispose();
    // A rejected local edit can be undone without changing the captured project.
    state = { kind: "idle", source };
    events.error(cause);
  }

  function picture(frame: SequencePicture, playing: boolean) {
    if (state.kind !== "active") return;
    step = frame.step;
    events.picture(frame, playing, state.revision);
  }

  function show(source: Capture, scene?: Scene) {
    if (scene) {
      const revision = Equal.equals(doc, source.accepted) ? source.input.revision : undefined;
      state = { kind: "active", source, scene, revision };
      if (scene.seek(doc, step)) return;
      scene.dispose();
    }
    const request = new AbortController();
    state = { kind: "opening", request, source };
    events.opening(false);
    events.sources(source.prepared.dependencies.assets);
    void openScene(editor, stage, source, doc, { picture, error: fail }, request.signal).then(
      (opened) => {
        if (request.signal.aborted) return opened.dispose();
        show(source, opened);
      },
      (error) => {
        if (!request.signal.aborted) fail(error);
      },
    );
  }

  function refresh() {
    const previous = suspend();
    const request = new AbortController();
    state = { kind: "capturing", request, previous };
    events.opening(!!previous);
    void capture(editor, file, request.signal, previous?.source.prepared).then(
      (source) => {
        if (request.signal.aborted) return;
        const reuse = previous?.source.prepared === source.prepared;
        if (previous && !reuse) previous.scene.dispose();
        show(source, reuse ? previous.scene : undefined);
      },
      (error) => {
        if (!request.signal.aborted) fail(error);
      },
    );
  }

  // A source handoff advances the project revision even when every status field compares equal.
  const unsubscribe = editor.connection.subscribe(() => {
    const { connection, status } = editor.connection.state;
    if (connection === "open" && !status.busy) refresh();
  });
  const unsubscribeContent = editor.contentState.subscribe(refresh);
  const unsubscribeDocuments = onProjectDocumentsPublished(() => {
    if (state.kind === "active" || state.kind === "opening") {
      const { input, prepared } = state.source;
      if (!conflictingDocument(input.documentModule, prepared.compiled)) return;
    }
    refresh();
  });
  refresh();
  return {
    seek(next, target) {
      const previous = doc;
      doc = next;
      step = target;
      if (state.kind === "active") show(state.source, state.scene);
      else if (previous !== next && state.kind !== "capturing" && state.source) {
        if (state.kind === "opening") {
          if (simulationInputs(previous) === simulationInputs(next)) return;
          state.request.abort();
        }
        show(state.source);
      }
    },
    play() {
      if (state.kind === "active") state.scene.play();
    },
    pause() {
      if (state.kind === "active") state.scene.pause();
    },
    dispose() {
      unsubscribe();
      unsubscribeContent();
      unsubscribeDocuments();
      suspend()?.scene.dispose();
    },
  };
}

async function openScene(
  editor: EditorService,
  { container, slot }: Stage,
  { path, input, accepted, prepared }: Capture,
  doc: SpatialSequenceDoc,
  events: { picture(frame: SequencePicture, playing: boolean): void; error(cause: unknown): void },
  signal: AbortSignal,
) {
  const { project } = editor;
  // A live gesture can change what onEnter reads before the edit reaches the session.
  const animations = Equal.equals(doc, accepted)
    ? input.animations
    : { ...input.animations, [path]: JSON.stringify(compileTimelineData(doc, path)) };
  const { registry } = input;
  const { compiled, frozen, wiring } = prepared;
  return openScopedEditor(
    (scope) =>
      Effect.gen(function* () {
        // The previous App may still be finalizing its renderer and canvas.
        yield* slot.takeScoped(1);
        const base = yield* createPlatform(container, input.assets, project.generatedFiles, {
          ...wiring.platformOptions,
          codeHash: project.codeHash,
          assetUrls: input.assetUrls,
          dataFiles: { ...wiring.platformOptions.dataFiles, ...animations },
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
          { ...input, animations },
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
                if (state !== "playing" || app.stepIndex >= doc.duration - 1) pause();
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
              if (!run.replacePresentation(next)) return false;
              run.seek(step);
              state = "seeking";
              schedule();
            } catch (error) {
              fail(error);
            }
            return true;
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
