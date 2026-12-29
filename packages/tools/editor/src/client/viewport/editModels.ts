import { machineClipRefs, type MachineDoc } from "@takten/animation/documents";
import { Animations } from "@takten/animation";
import { Assets, type AssetRegistry } from "@takten/assets";
import { siblingSource } from "@takten/build/runtime";
import type { ModelLevel } from "@takten/build/model-level";
import type { DataRoot } from "@takten/commands";
import type { App } from "@takten/core";
import { PlatformError } from "@takten/platform";
import { RequestError, type ClientState } from "@takten/session/client";
import type { Problem } from "@takten/tools-host";
import { Effect } from "effect";
import type { EditorService } from "../editor";

import type { ModelGeneration } from "../../modelGeneration";

interface Loading {
  readonly kind: "loading";
  readonly revision: number;
  readonly controller: AbortController;
  readonly result: Promise<ModelGeneration>;
}

interface ModelEntry {
  active?: ModelGeneration;
  pending?: Loading | { readonly kind: "staged"; readonly generation: ModelGeneration };
}

function isModel(path: string) {
  return path.endsWith(".voxel") || /\.(?:glb|lod)$/i.test(path);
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

  private request(model: string, entry: ModelEntry): Loading {
    this.invalidated.delete(model);
    const controller = new AbortController();
    const result = this.fetch(model, controller.signal);
    return (entry.pending = { kind: "loading", revision: this.revision, controller, result });
  }

  private rejected(model: string, entry: ModelEntry, request: Loading, error: unknown) {
    delete entry.pending;
    if (!(error instanceof RequestError)) return;
    this.invalidated.set(model, request.revision);
    // The input that blocked this request may have changed before the error arrived.
    if (request.revision !== this.revision) this.redraw();
  }

  private async load(model: string): Promise<ModelGeneration> {
    const entry = this.entry(model);
    if (entry.pending?.kind === "staged") return entry.pending.generation;
    if (entry.active) return entry.active;
    if (entry.pending) return entry.pending.result;
    const pending = this.request(model, entry);
    try {
      const generation = await pending.result;
      pending.controller.signal.throwIfAborted();
      entry.active = generation;
      delete entry.pending;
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
        Effect.tryPromise({
          try: () => this.load(model),
          catch: (error) => error,
        }).pipe(Effect.catch((error) => Effect.sync(() => this.editor.report(error)))),
      { concurrency: 2, discard: true },
    );
  }

  start(app: App) {
    const animations = app.tryGet(Animations);
    if (!animations) return;
    const clips = new Map<string, ModelGeneration["clips"][string]>();
    const machines = new Map<string, ModelGeneration["machines"][string]>();
    for (const { active } of this.entries.values()) {
      if (active)
        for (const [name, machine] of Object.entries(active.machines)) machines.set(name, machine);
      if (active) for (const [name, clip] of Object.entries(active.clips)) clips.set(name, clip);
    }
    animations.replaceClips(clips, machines);
  }

  text(path: string) {
    if (!isModel(path)) return;
    return Effect.tryPromise({
      try: async () => (await this.load(path)).descriptor,
      catch: (error) => new PlatformError({ detail: `${path}: ${String(error)}` }),
    });
  }

  url(path: string) {
    const source = siblingSource(path);
    const entry = source && this.entries.get(source);
    if (!entry) return;
    const next = entry.pending;
    return (
      (next?.kind === "staged" ? next.generation.parts[path] : undefined) ??
      entry.active?.parts[path]
    );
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
        if (
          uses(active, file, name) ||
          (pending?.kind === "staged" && uses(pending.generation, file, name))
        )
          changed.add(path);
      }
    }
    if (assets !== previous.assets) {
      for (const model of this.entries.keys())
        if (/\.(?:glb|lod)$/i.test(model)) changed.add(model);
    }
    for (const model of changed) {
      const entry = this.entry(model);
      if (entry.pending?.kind === "loading") entry.pending.controller.abort();
      delete entry.pending;
      this.invalidated.set(model, undefined);
    }
  }

  sync(app: App) {
    if (this.editor.connection.state.status.busy) return;
    for (const [model, refusedAt] of this.invalidated) {
      if (refusedAt !== this.revision) void this.refresh(app, model);
    }
  }

  private async refresh(app: App, model: string) {
    const entry = this.entry(model);
    const pending = this.request(model, entry);
    try {
      const generation = await pending.result;
      if (entry.pending !== pending) return;
      const staged = { kind: "staged", generation } as const;
      entry.pending = staged;
      const animations = app.tryGet(Animations);
      const clips = new Map(Object.entries(generation.clips));
      const machines = new Map(Object.entries(generation.machines));
      const cancelled = () => {
        if (entry.pending === staged) delete entry.pending;
      };
      const failed = (error: unknown) => {
        if (entry.pending !== staged) return;
        cancelled();
        this.editor.report(error);
      };
      const commit = () => {
        if (entry.pending !== staged) return false;
        animations?.replaceClips(clips, machines);
        entry.active = generation;
        delete entry.pending;
        this.redraw();
        return true;
      };
      try {
        const registry = app.tryGet(Assets) as AssetRegistry | undefined;
        if (
          !registry?.reload("model3d", model, {
            related: { clips, machines, animations },
            ready: this.redraw,
            commit,
            failed,
            cancelled,
          })
        )
          commit();
      } catch (error) {
        failed(error);
      }
    } catch (error) {
      if (entry.pending !== pending) return;
      this.rejected(model, entry, pending, error);
      this.editor.report(error);
    }
  }

  dispose() {
    this.unsubscribe();
    this.invalidated.clear();
    for (const entry of this.entries.values()) {
      if (entry.pending?.kind === "loading") entry.pending.controller.abort();
      delete entry.pending;
      delete entry.active;
    }
    this.entries.clear();
  }
}
