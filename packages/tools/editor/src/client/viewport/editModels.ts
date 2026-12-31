import { machineClipRefs, type MachineDoc } from "@takten/animation/documents";
import { Animations } from "@takten/animation";
import { Assets, type AssetRegistry, type AssetReplacement } from "@takten/assets";
import { siblingSource } from "@takten/build/runtime";
import type { ModelLevel } from "@takten/build/model-level";
import type { DataRoot } from "@takten/commands";
import type { App } from "@takten/core";
import { PlatformError } from "@takten/platform";
import { RequestError, type ClientState } from "@takten/session/client";
import type { Problem } from "@takten/tools-host";
import { Deferred, Effect, Result } from "effect";
import type { EditorService } from "../editor";
import { runEditorPromise } from "../runtime";

import type { ModelGeneration } from "../../modelGeneration";

interface ModelSelection {
  readonly family: readonly string[];
  readonly revision: number;
  readonly controller: AbortController;
}

interface ModelRequest {
  readonly selection: ModelSelection;
  readonly result: Promise<ModelGeneration>;
  /** Only the registry's current replacement roots can read private bytes. */
  staged?: ModelGeneration;
  /** Readers waiting for this publication have no usable previous generation. */
  firstRead?: Deferred.Deferred<ModelGeneration, unknown>;
  clearDeferral?: () => void;
}

interface ModelEntry {
  active?: ModelGeneration;
  pending?: ModelRequest;
}

function awaitPublication(pending: ModelRequest) {
  pending.firstRead ??= Deferred.makeUnsafe<ModelGeneration, unknown>();
  return Deferred.await(pending.firstRead);
}

function install(entry: ModelEntry, generation: ModelGeneration) {
  const pending = entry.pending;
  entry.active = generation;
  delete entry.pending;
  pending?.clearDeferral?.();
  if (pending?.firstRead) Deferred.doneUnsafe(pending.firstRead, Effect.succeed(generation));
}

function cancel(entry: ModelEntry, error?: unknown) {
  const pending = entry.pending;
  if (!pending) return;
  delete entry.pending;
  const { controller } = pending.selection;
  controller.abort(error);
  pending.clearDeferral?.();
  if (pending.firstRead)
    Deferred.doneUnsafe(pending.firstRead, Effect.fail(controller.signal.reason));
}

function isModel(path: string) {
  return path.endsWith(".voxel") || /\.(?:glb|lod)$/i.test(path);
}

function ownsAnimations(generation: ModelGeneration) {
  return Object.keys(generation.clips).length > 0 || Object.keys(generation.machines).length > 0;
}

function animationData(generations: Iterable<ModelGeneration | undefined>) {
  const clips = new Map<string, ModelGeneration["clips"][string]>();
  const machines = new Map<string, ModelGeneration["machines"][string]>();
  for (const generation of generations) {
    if (!generation) continue;
    for (const [name, clip] of Object.entries(generation.clips)) clips.set(name, clip);
    for (const [name, machine] of Object.entries(generation.machines)) machines.set(name, machine);
  }
  return { clips, machines };
}

function sourceOf(file: string, value: DataRoot) {
  if (!("model" in value)) return;
  if (file.endsWith(".motion3d.json") && typeof value.model === "string") return value.model;
  const model = value.model;
  if (
    file.endsWith(".clip.json") &&
    model &&
    typeof model === "object" &&
    "source" in model &&
    typeof model.source === "string"
  ) {
    return model.source;
  }
  return undefined;
}

function uses(generation: ModelGeneration | undefined, file: string, asset: string | null) {
  return (
    generation &&
    (generation.motionFile === file ||
      (asset &&
        (Object.hasOwn(generation.machines, asset) || Object.hasOwn(generation.clips, asset))))
  );
}

/** Owns the editor's private model bytes. Play receives an independent frozen build. */
export class EditModels {
  // Keep requested paths after initial failure so a file notification can repair them.
  private readonly entries = new Map<string, ModelEntry>();
  // An invalidated model can refresh immediately unless this selection was already refused.
  private readonly invalidated = new Map<string, number | undefined>();
  private revision = 0;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly editor: EditorService,
    private readonly redraw: () => void,
  ) {
    // A selection can be superseded between frames, even while the first load is in flight.
    let previous = editor.connection.state;
    this.unsubscribe = editor.connection.subscribe(() => {
      const current = editor.connection.state;
      this.changed(previous, current);
      previous = current;
    });
  }

  private entry(model: string): ModelEntry {
    let entry = this.entries.get(model);
    if (!entry) {
      entry = {};
      this.entries.set(model, entry);
    }
    return entry;
  }

  private async fetch(model: string, signal: AbortSignal): Promise<ModelGeneration> {
    const { data, ok, text } = await this.editor.service.requestJson<ModelGeneration | Problem>(
      "POST",
      "/api/models/generation",
      { model },
      signal,
    );
    signal.throwIfAborted();
    if (!ok || !data || "message" in data) {
      if (!data || !("message" in data))
        throw new Error(text || `Missing model generation for ${model}`);
      const { message, file, path } = data;
      // Compilation reports document diagnostics directly, before a session command is involved.
      const code = data.code === "document" ? "INVALID_DOCUMENT" : data.code;
      if (
        code === "INVALID_DOCUMENT" ||
        code === "TRANSACTION_OPEN" ||
        code === "CONFLICT" ||
        code === "FILE_CHANGED" ||
        code === "NOT_ALLOWED"
      ) {
        throw new RequestError({
          code,
          message,
          issues: file ? [{ file, path: path ?? "", message }] : [],
        });
      }
      throw new Error(message);
    }
    return data;
  }

  private selection(family: readonly string[]): ModelSelection {
    return { family, revision: this.revision, controller: new AbortController() };
  }

  private request(model: string, entry: ModelEntry, selection: ModelSelection): ModelRequest {
    this.invalidated.delete(model);
    const result = this.fetch(model, selection.controller.signal);
    return (entry.pending = { selection, result });
  }

  private rejected(model: string, entry: ModelEntry, request: ModelRequest, error: unknown) {
    cancel(entry, error);
    if (!(error instanceof RequestError)) return;
    this.invalidated.set(model, request.selection.revision);
    // The input that blocked this request may have changed before the error arrived.
    if (request.selection.revision !== this.revision) this.redraw();
  }

  private load(model: string) {
    return Effect.suspend(() => {
      const entry = this.entry(model);
      const available = entry.pending?.staged ?? entry.active;
      if (available) return Effect.succeed(available);
      if (entry.pending) return awaitPublication(entry.pending);
      return Effect.tryPromise({
        try: () => this.initial(model, entry),
        catch: (error) => error,
      });
    });
  }

  private async initial(model: string, entry: ModelEntry) {
    const pending = this.request(model, entry, this.selection([model]));
    try {
      const generation = await pending.result;
      pending.selection.controller.signal.throwIfAborted();
      install(entry, generation);
      return generation;
    } catch (error) {
      if (entry.pending === pending) this.rejected(model, entry, pending, error);
      throw error;
    }
  }

  /** Resolve gameplay clips before machines ask for them on startup. Other models load on demand. */
  prime() {
    const models = new Set<string>();
    const state = this.editor.connection.state;
    for (const file of state.data.keys()) {
      if (file.endsWith(".machine.json") || file.endsWith(".clip.json"))
        this.collect(state, file, models);
    }
    return Effect.forEach(
      models,
      (model) =>
        this.load(model).pipe(
          Effect.catch((error) => Effect.sync(() => this.editor.report(error))),
        ),
      { concurrency: 2, discard: true },
    );
  }

  start(app: App) {
    const animations = app.tryGet(Animations);
    if (!animations) return;
    const { clips, machines } = animationData(
      Array.from(this.entries.values(), ({ active }) => active),
    );
    animations.replaceClips(clips, machines);
  }

  text(path: string) {
    if (!isModel(path)) return;
    return this.load(path).pipe(
      Effect.map((generation) => generation.descriptor),
      Effect.mapError((error) => new PlatformError({ detail: `${path}: ${String(error)}` })),
    );
  }

  url(path: string) {
    const source = siblingSource(path);
    const entry = source && this.entries.get(source);
    if (!entry) return;
    return entry.pending?.staged?.parts[path] ?? entry.active?.parts[path];
  }

  private collect(state: ClientState, file: string, changed: Set<string>) {
    const value = state.data.get(file);
    if (!value) return;
    if (/\.(?:voxel|lod)$/.test(file)) {
      const path = this.editor.assetPathOf(file);
      if (path && this.entries.has(path)) changed.add(path);
      return;
    }
    const draft = state.status.sourceDraftAssets?.[file];
    if (file.endsWith(".machine.json")) {
      const paths =
        draft ??
        machineClipRefs(value as unknown as MachineDoc).map((ref) =>
          typeof ref === "string" ? ref : ref.library,
        );
      for (const path of paths) {
        if (isModel(path)) changed.add(path);
        else if (path.endsWith(".clip.json"))
          this.collect(state, this.editor.assetFileOf(path), changed);
      }
      return;
    }
    if (!file.endsWith(".clip.json") && !file.endsWith(".motion3d.json")) return;
    const model = draft?.find(isModel) ?? sourceOf(file, value);
    if (model && (this.entries.has(model) || file.endsWith(".clip.json"))) changed.add(model);
    if (model && file.endsWith(".motion3d.json")) {
      for (const path of this.entries.keys()) {
        if (!path.endsWith(".lod")) continue;
        const level = state.data.get(this.editor.assetFileOf(path)) as ModelLevel | undefined;
        if (level?.source === model) changed.add(path);
      }
    }
  }

  private changed(previous: ClientState, current: ClientState) {
    const { data, assets, status } = current;
    const before = previous.status;
    const files = new Set<string>();
    if (data !== previous.data) {
      for (const [file, value] of previous.data) if (data.get(file) !== value) files.add(file);
      for (const file of data.keys()) if (!previous.data.has(file)) files.add(file);
    }
    if (before.sourceDrafts !== status.sourceDrafts) {
      for (const file of Object.keys({ ...before.sourceDrafts, ...status.sourceDrafts })) {
        if (before.sourceDrafts?.[file] === status.sourceDrafts?.[file]) continue;
        files.add(file);
      }
    }
    if (
      files.size ||
      (before.busy && !status.busy) ||
      (before.conflicts.length && !status.conflicts.length) ||
      (before.diskProblems.length && !status.diskProblems.length) ||
      data !== previous.data ||
      assets !== previous.assets ||
      current.documents !== previous.documents
    )
      this.revision++;

    const changed = new Set<string>();
    for (const file of files) {
      this.collect(previous, file, changed);
      this.collect(current, file, changed);
      if (!/\.(?:motion3d|machine|clip)\.json$/.test(file)) continue;
      const name = this.editor.assetPathOf(file);
      for (const [path, { active, pending }] of this.entries) {
        if (uses(active, file, name) || uses(pending?.staged, file, name)) changed.add(path);
      }
    }
    if (assets !== previous.assets) {
      for (const model of this.entries.keys())
        if (/\.(?:glb|lod)$/i.test(model)) changed.add(model);
    }
    for (const model of changed) {
      const entry = this.entry(model);
      // An edit to one candidate supersedes the entire unpublished family.
      if (entry.pending) for (const sibling of entry.pending.selection.family) changed.add(sibling);
      cancel(entry);
      this.invalidated.set(model, undefined);
    }
  }

  sync(app: App) {
    const { data, status } = this.editor.connection.state;
    if (status.busy || !this.invalidated.size) return;
    const assets = app.tryGet(Assets);
    const families = new Map<string, string[]>();
    for (const [model, refusedAt] of this.invalidated) {
      if (refusedAt === this.revision) continue;
      // An animation library still belongs to its levels after its mesh is evicted.
      const state = assets?.status(assets.declare("model3d", model)).state;
      const { active } = this.entry(model);
      if (state === "released" && active && !ownsAnimations(active)) {
        // Forget cached bytes of an evicted display model. A later visit will
        // resolve the current edit without waking an excluded group now.
        this.entries.delete(model);
        this.invalidated.delete(model);
        continue;
      }
      const level = model.endsWith(".lod")
        ? (data.get(this.editor.assetFileOf(model)) as ModelLevel | undefined)
        : undefined;
      const source = level?.source ?? model;
      const family = families.get(source);
      if (family) family.push(model);
      else families.set(source, [model]);
    }
    for (const family of families.values()) void this.refresh(app, family);
  }

  private async refresh(app: App, paths: readonly string[]) {
    const selection = this.selection(paths);
    const requests = paths.map((model) => {
      const entry = this.entry(model);
      return { model, entry, pending: this.request(model, entry, selection) };
    });
    const current = () => requests.every(({ entry, pending }) => entry.pending === pending);
    const clear = (error?: unknown) => {
      for (const { model, entry, pending } of requests) {
        if (entry.pending === pending) this.rejected(model, entry, pending, error);
      }
    };
    const failed = (error: unknown) => {
      const report = current();
      clear(error);
      if (report) this.editor.report(error);
    };
    try {
      const generations = await Promise.all(requests.map(({ pending }) => pending.result));
      if (!current()) return clear();
      const registry = app.tryGet(Assets) as AssetRegistry | undefined;
      const animations = app.tryGet(Animations);
      const { clips, machines } = animationData(generations);
      const commit = () => {
        if (!current()) return false;
        animations?.replaceClips(clips, machines);
        for (const [index, { model, entry }] of requests.entries()) {
          const generation = generations[index]!;
          install(entry, generation);
          if (
            registry?.status(registry.declare("model3d", model)).state === "released" &&
            !ownsAnimations(generation)
          )
            this.entries.delete(model);
        }
        this.redraw();
        return true;
      };
      if (!registry) {
        commit();
        return;
      }
      const members = requests.map((request, index) => ({
        ...request,
        generation: generations[index]!,
        handle: registry.declare("model3d", request.model),
      }));
      stageFamily(registry, selection, members, {
        current,
        commit,
        failed,
        cancelled: clear,
        ready: this.redraw,
        related: { clips, machines, animations },
      });
    } catch (error) {
      failed(error);
    }
  }

  dispose() {
    this.unsubscribe();
    this.invalidated.clear();
    for (const entry of this.entries.values()) {
      cancel(entry);
      delete entry.active;
    }
    this.entries.clear();
  }
}

interface ModelCandidate {
  readonly model: string;
  readonly handle: number;
  readonly entry: ModelEntry;
  readonly pending: ModelRequest;
  readonly generation: ModelGeneration;
}

/** One compiled family may outlive several sets of installed levels. */
function stageFamily(
  registry: AssetRegistry,
  { family, revision, controller }: ModelSelection,
  members: readonly ModelCandidate[],
  edit: Required<AssetReplacement<"model3d">> & { current(): boolean },
) {
  const state = ({ handle }: ModelCandidate) => registry.status(handle).state;
  const returning = (member: ModelCandidate) =>
    member.entry.active && !member.pending.firstRead && state(member) === "pending";
  const stage = async () => {
    if (!edit.current()) return;
    try {
      // A first reader must not occupy the loader slot needed to stage its
      // siblings. A previous failed decode can still have cached bytes.
      for (const member of members) {
        const { entry, pending, handle } = member;
        if (!entry.active || state(member) === "failed")
          pending.clearDeferral ??= registry.deferLoad(handle, awaitPublication(pending));
      }
      const loading = members.filter(returning);
      if (loading.length) {
        // whenLoaded starts released files. Only join readers still in flight.
        const ready = Effect.suspend(() =>
          registry.whenLoaded(loading.filter(returning).map(({ handle }) => handle)),
        );
        const result = await runEditorPromise(Effect.result(ready), controller.signal);
        if (!edit.current()) return;
        if (Result.isFailure(result)) {
          const error = result.failure;
          if (error._tag === "NoLoaderError") {
            if (error.files.every(({ kind }) => kind === "model3d")) return edit.cancelled();
            return edit.failed(error);
          }
          // A failed read of the previous revision can now be repaired. A
          // failed dependency outside this edit still blocks publication.
          const repairable = error.failures.every(({ handle }) =>
            loading.some((member) => member.handle === handle && state(member) === "failed"),
          );
          if (!repairable) return edit.failed(error);
        }
        void stage();
        return;
      }
      const roots = members.filter((member) => state(member) === "loaded");
      const group = members.length > 1 && roots.length > 0;
      if (!roots.length) {
        const first = members.find((member) => state(member) !== "released");
        if (!first) {
          edit.commit();
          return;
        }
        roots.push(first);
      }
      for (const { pending, generation } of roots) pending.staged = generation;
      let rejoined = false;
      const commit = () => {
        if (!edit.current()) return false;
        // Reject a partial swap before regrouping. The registry discards the
        // old batch and calls cancelled only after detaching all its roots.
        rejoined = members.some(
          (member) => !member.pending.staged && (state(member) === "loaded" || returning(member)),
        );
        if (rejoined || !edit.commit()) return false;
        // A failed first load has no installed value to swap. Only the newly
        // published bytes can repair it alongside its displayed siblings.
        for (const member of members) if (state(member) === "failed") registry.retry(member.handle);
        return true;
      };
      const cancelled = () => {
        if (!edit.current()) return;
        for (const { pending } of roots) delete pending.staged;
        if (rejoined || roots.some((member) => state(member) === "released")) void stage();
        else edit.cancelled();
      };
      const callbacks = { ready: edit.ready, failed: edit.failed, commit, cancelled };
      const accepted = group
        ? registry.reloadGroup(
            {
              id: family.join(", "),
              revision: String(revision),
              roots: roots.map(({ model }) => ({ asset: "model3d", path: model })),
            },
            { ...callbacks, related: { model3d: edit.related } },
          )
        : registry.reload("model3d", roots[0]!.model, { ...callbacks, related: edit.related });
      if (!accepted) edit.cancelled();
    } catch (error) {
      if (edit.current()) edit.failed(error instanceof Error ? error : new Error(String(error)));
    }
  };
  void stage();
}
