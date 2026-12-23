import {
  vfxDuration,
  VFX_LIBRARY_SUFFIX,
  type VfxDoc,
  type VfxCost,
  type VfxInspection,
  type VfxTrace,
  type VfxParticleId,
} from "@takten/animation/vfx";
import type { QualityTier } from "@takten/render";
import { Effect } from "effect";
import { createVfxStage, type VfxCamera } from "./vfxRenderer";
import {
  closeEditorScope,
  createPlatform,
  openScopedEditor,
  Store,
  type EditorService,
} from "../../client/api";
import { navigation3D } from "../../client/projectDocuments";
import { EditModels } from "../../client/viewport/editModels";
import { CURVE_SUFFIX, EFFECT_SUFFIX, GRADIENT_SUFFIX } from "./model";

type ParticlePoint = { time: number; position: { x: number; y: number; z: number } };
export function previewDuration(doc: VfxDoc) {
  return doc.lifetime ? 10 : vfxDuration(doc);
}
export interface Playback {
  orthographic: { height: number; pitch: number } | undefined;
  time: number;
  playing: boolean;
  loop: boolean;
  seed: number;
  quality: QualityTier;
  muted: ReadonlySet<string>;
  solo: string | null;
  status: { kind: "loading" } | { kind: "ready" } | { kind: "error"; message: string };
  displayed: number | null;
  costs: readonly VfxCost[];
  target: "webgl2" | "webgpu";
  trace: VfxTrace;
  particle: VfxParticleId | undefined;
  evidence: ReturnType<Stage["evidence"]> | undefined;
  sample: VfxInspection["current"] | undefined;
  contributions: ReturnType<Stage["draw"]>;
  path: readonly ParticlePoint[];
  selected: ReturnType<VfxInspection["particle"]>;
}

export class Transport extends Store<Playback> {
  camera: VfxCamera | undefined;
  inspection: Pick<VfxInspection, "sourceRevisions"> | undefined;
  constructor() {
    super({
      orthographic: undefined,
      time: 0,
      playing: false,
      loop: true,
      seed: 1,
      quality: "high",
      target: "webgl2",
      muted: new Set(),
      solo: null,
      status: { kind: "loading" },
      displayed: null,
      costs: [],
      trace: {},
      particle: undefined,
      evidence: undefined,
      sample: undefined,
      contributions: undefined,
      path: [],
      selected: undefined,
    });
  }
  readonly get = () => this.state.time;
  /** Copy tick history only when exporting the displayed frame. */
  recordedTrace(): VfxTrace {
    const sourceRevisions = this.inspection?.sourceRevisions;
    return sourceRevisions?.length ? { ...this.state.trace, sourceRevisions } : this.state.trace;
  }
  seek(time: number, duration: number) {
    this.set({ time: Math.max(0, Math.min(time, duration)), playing: false });
  }
  stepBy(count: number, step: number, duration: number) {
    const frame = Math.round(this.state.time / step);
    this.seek((frame + count) * step, duration);
  }
  toggle(duration: number) {
    this.set({
      playing: !this.state.playing,
      time: this.state.time >= duration ? 0 : this.state.time,
    });
  }
  fail(error: unknown) {
    this.set({
      playing: false,
      status: { kind: "error", message: error instanceof Error ? error.message : String(error) },
    });
  }
}

/** Recreate the asset registry only for changes to its file inputs. Composition edits reuse its renderer. */
export function watchPreviewSources(editor: EditorService, refresh: () => void) {
  let previous = editor.connection.state;
  return editor.connection.subscribe(() => {
    const next = editor.connection.state;
    const before = previous;
    previous = next;
    if (next.assets !== before.assets) return refresh();
    if (next.data === before.data) return;
    for (const file of new Set([...before.data.keys(), ...next.data.keys()])) {
      if (
        before.data.get(file) !== next.data.get(file) &&
        [EFFECT_SUFFIX, CURVE_SUFFIX, GRADIENT_SUFFIX, VFX_LIBRARY_SUFFIX, ".voxel"].some((s) =>
          file.endsWith(s),
        )
      )
        return refresh();
    }
  });
}

export function openStage(
  editor: EditorService,
  container: HTMLElement,
  surface: HTMLCanvasElement,
  space: VfxDoc["space"],
  programs: boolean,
  signal: AbortSignal,
  file: string,
  clock: Transport,
) {
  return openScopedEditor(
    (scope) =>
      Effect.gen(function* () {
        const spatial = space === "spatial";
        const models = spatial ? new EditModels(editor, () => {}) : undefined;
        if (models) yield* Effect.addFinalizer(() => Effect.sync(() => models.dispose()));
        const { assets, data } = editor.connection.state;
        const files: Record<string, string> = Object.create(null);
        for (const [file, content] of data) {
          const path = editor.assetPathOf(file);
          if (
            path &&
            [EFFECT_SUFFIX, CURVE_SUFFIX, GRADIENT_SUFFIX, VFX_LIBRARY_SUFFIX].some((s) =>
              path.endsWith(s),
            )
          )
            files[path] = JSON.stringify(content);
        }
        const platform = yield* createPlatform(container, assets, editor.project.generatedFiles, {
          dataFiles: () => files,
          ...(models && { models }),
        });
        const path = editor.assetPathOf(file) ?? file;
        const stage = yield* createVfxStage(
          platform,
          surface,
          space,
          path,
          editor.project.particleEffects,
          editor.project.vfxSubjects?.[path],
          {
            ...(programs && {
              game: editor.project.game,
              tables: Object.keys(editor.contentSnapshot.state.mainTables).length > 0,
              navigation3D,
            }),
            target: clock.state.target,
            ...(clock.camera && { camera: clock.camera }),
          },
        );
        return Object.assign(stage, { dispose: () => closeEditorScope(scope) });
      }),
    signal,
  );
}

export type Stage = Awaited<ReturnType<typeof openStage>>;

/** Coalesce scrubs and camera changes. Only a sampled and drawn frame advances the displayed time. */
export function display(
  stage: Pick<Stage, "subject" | "draw" | "platform" | "orbit" | "present" | "evidence"> & {
    canvas: EventTarget;
  },
  preview: VfxInspection,
  doc: VfxDoc,
  clock: Transport,
  signal: AbortSignal,
  duration = previewDuration(doc),
) {
  let frame: number | undefined;
  let device: "available" | "lost" = "available";
  let last = 0;
  let sampled = -1;
  let path: ParticlePoint[] = [];
  let previous: Playback | undefined;
  let mask: ReadonlySet<string>;
  const ready = { kind: "ready" } as const;
  const loading = { kind: "loading" } as const;
  function schedule() {
    if (device === "available" && frame === undefined && !signal.aborted)
      frame = requestAnimationFrame(draw);
  }
  function sample(time: number, measure = true) {
    const contributions = stage.draw(preview, time, mask, measure);
    const { particle } = clock.state;
    if (particle) {
      const point = preview.particle(particle);
      if (time <= sampled) path = path.filter((p) => p.time < time);
      if (point) path = [...path.slice(-127), { time, position: point.position }];
    }
    sampled = time;
    return contributions;
  }
  function draw(now: number) {
    frame = undefined;
    const { time, playing, loop, solo, muted } = clock.state;
    let next = Math.min(time, duration);
    if (playing && previous?.playing && previous.status.kind === "ready" && duration > 0) {
      next += Math.max(0, now - last) / 1000;
      if (next >= duration) next = loop ? next % duration : duration;
    }
    if (previous?.solo !== solo || previous.muted !== muted) {
      const ids = [...doc.layers.map((layer) => layer.id), ...(stage.subject?.contributions ?? [])];
      mask = solo && ids.includes(solo) ? new Set(ids.filter((id) => id !== solo)) : muted;
    }
    try {
      // A controlled particle sample takes effect at app.frame. Leave the visible frame intact
      // between batches and read the newest seek target at the beginning of each one.
      if (doc.space === "planar" || clock.state.particle) {
        const deadline = performance.now() + 5;
        let tick = sampled < 0 || next < sampled ? 0 : Math.floor(sampled * 60 + 1e-9) + 1;
        const batchEnd = tick + 12;
        while (tick / 60 < next) {
          sample(tick++ / 60, false);
          if (tick >= batchEnd || performance.now() >= deadline) {
            previous = undefined;
            clock.set({ time: next, status: loading });
            schedule();
            return;
          }
        }
      }
      const contributions = sample(next);
      previous = undefined;
      if (!stage.present()) {
        // A lost context or zero-sized viewport has no frame to publish. Wait for a redraw
        // event or a new request, without advancing playback by the time spent waiting.
        clock.set({ time: next, status: loading });
        previous = clock.state;
        return;
      }
      last = now;
      const current = preview.current;
      clock.inspection = preview;
      clock.set({
        time: next,
        playing: playing && next < duration,
        displayed: next,
        costs: current.costs,
        sample: current,
        contributions,
        evidence: stage.evidence(),
        path,
        selected: clock.state.particle && preview.particle(clock.state.particle),
        status: ready,
      });
      previous = clock.state;
      if (previous.playing) schedule();
    } catch (error) {
      stop();
      clock.fail(error);
    }
  }
  const unsubscribe = clock.subscribe(() => {
    const { time, playing, solo, muted } = clock.state;
    if (
      previous &&
      (time !== previous.time ||
        clock.state.orthographic !== previous.orthographic ||
        playing !== previous.playing ||
        solo !== previous.solo ||
        muted !== previous.muted)
    )
      schedule();
  });
  stage.orbit?.addEventListener("change", schedule);
  function lost() {
    device = "lost";
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    clock.fail("WebGL2 context lost");
  }
  function restored() {
    device = "available";
    schedule();
  }
  stage.canvas.addEventListener("webglcontextlost", lost);
  stage.canvas.addEventListener("webglcontextrestored", restored);
  const stopResize = stage.platform.onResize(schedule);
  function stop() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    stage.orbit?.removeEventListener("change", schedule);
    stage.canvas.removeEventListener("webglcontextlost", lost);
    stage.canvas.removeEventListener("webglcontextrestored", restored);
    stopResize();
    unsubscribe();
    if (clock.inspection === preview) clock.inspection = undefined;
    preview.cancel();
    signal.removeEventListener("abort", stop);
  }
  signal.addEventListener("abort", stop, { once: true });
  schedule();
}
