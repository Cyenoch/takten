import { machineClipRefs, type MachineDoc, type ClipDoc } from "@takten/animation/documents";
import { Animations } from "@takten/animation";
import { Assets, type AssetRegistry } from "@takten/assets";
import { siblingSource } from "@takten/build/runtime";
import type { DataRoot, DataSet } from "@takten/commands";
import type { App } from "@takten/core";
import { PlatformError } from "@takten/platform";
import { Effect } from "effect";
import type { EditorService } from "../editor";

import type { ModelGeneration } from "../../modelGeneration";

interface Loading {
  readonly kind: "loading";
  readonly controller: AbortController;
  readonly result: Promise<ModelGeneration>;
}

interface ModelEntry {
  active?: ModelGeneration;
  pending?: Loading | { readonly kind: "staged"; readonly generation: ModelGeneration };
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

/** Owns the editor's private model bytes. Play receives an independent frozen build. */
export class EditModels {
  // Keep requested paths after initial failure so a file notification can repair them.
  private readonly entries = new Map<string, ModelEntry>();
  private data: DataSet;
  private assets: readonly string[];

  constructor(
    private readonly editor: EditorService,
    private readonly redraw: () => void,
  ) {
    const { data, assets } = editor.connection.state;
    this.data = data;
    this.assets = assets;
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
    const { data, ok, text } = await this.editor.service.requestJson<
      ModelGeneration | { message: string }
    >("POST", "/api/models/generation", { model }, signal);
    signal.throwIfAborted();
    if (!ok || !data || "message" in data) {
      throw new Error(
        data && "message" in data ? data.message : text || `Missing model generation for ${model}`,
      );
    }
    return data;
  }

  private request(model: string, entry: ModelEntry): Loading {
    if (entry.pending?.kind === "loading") entry.pending.controller.abort();
    const controller = new AbortController();
    const result = this.fetch(model, controller.signal);
    return (entry.pending = { kind: "loading", controller, result });
  }

  private async load(model: string): Promise<ModelGeneration> {
    const entry = this.entry(model);
    if (entry.pending?.kind === "staged") return entry.pending.generation;
    if (entry.active) return entry.active;
    if (entry.pending) return entry.pending.result;
    const pending = this.request(model, entry);
    try {
      const generation = await pending.result;
      if (entry.pending === pending) entry.active = generation;
      return generation;
    } finally {
      if (entry.pending === pending) delete entry.pending;
    }
  }

  /** Resolve gameplay clips before machines ask for them on startup. Other models load on demand. */
  prime() {
    const models = new Set<string>();
    for (const [file, value] of this.data) {
      if (file.endsWith(".machine.json")) {
        for (const ref of machineClipRefs(value as unknown as MachineDoc))
          if (typeof ref !== "string") models.add(ref.library);
      }
      if (!file.endsWith(".clip.json")) continue;
      const path = sourceOf(file, value);
      if (path) models.add(path);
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
    if (!path.endsWith(".voxel") && !/\.glb$/i.test(path)) return;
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

  sync(app: App) {
    const { data, assets } = this.editor.connection.state;
    if (data === this.data && assets === this.assets) return;
    const changed = new Set<string>();
    if (data !== this.data) {
      const collect = (from: DataSet, to: DataSet) => {
        for (const [file, value] of from) {
          if (to.get(file) === value) continue;
          if (file.endsWith(".machine.json")) {
            for (const [path, entry] of this.entries) {
              if (
                entry.active &&
                Object.hasOwn(entry.active.machines, this.editor.assetPathOf(file)!)
              )
                changed.add(path);
            }
            for (const ref of machineClipRefs(value as unknown as MachineDoc)) {
              const path =
                typeof ref === "string"
                  ? (from.get(this.editor.assetFileOf(ref)) as ClipDoc | undefined)?.model?.source
                  : ref.library;
              if (path) changed.add(path);
            }
          }
          const model = file.endsWith(".voxel")
            ? this.editor.assetPathOf(file)
            : sourceOf(file, value);
          if (model && (this.entries.has(model) || file.endsWith(".clip.json"))) changed.add(model);
        }
      };
      collect(this.data, data);
      collect(data, this.data);
    }
    if (assets !== this.assets) {
      for (const model of this.entries.keys()) if (/\.glb$/i.test(model)) changed.add(model);
    }
    this.assets = assets;
    this.data = data;
    for (const model of changed) void this.refresh(app, model);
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
      delete entry.pending;
      this.editor.report(error);
    }
  }

  dispose() {
    for (const entry of this.entries.values()) {
      if (entry.pending?.kind === "loading") entry.pending.controller.abort();
      delete entry.pending;
      delete entry.active;
    }
    this.entries.clear();
  }
}
