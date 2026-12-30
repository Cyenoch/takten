import { readVfx, type VfxSubject } from "@takten/animation/vfx";
import { DEFAULT_BUDGETS, type ParticleEffectsInput } from "@takten/particles";
import { effectLimits } from "@takten/render";
import { Effect } from "effect";
import { createPlatform } from "../../client/platform";
import { runEditorPromise } from "../../client/runtime";
import type { VfxRequest, VfxReport, VfxFrame } from "../../vfxInspection";
import { createVfxStage, frameCoverage, type StageOptions } from "./vfxRenderer";

function rendererName(canvas: HTMLCanvasElement, backend: VfxFrame["cost"]["backend"]) {
  if (backend === "webgpu") {
    const adapter = canvas.getContext("webgpu")?.getConfiguration?.()?.device.adapterInfo;
    return adapter?.description || adapter?.architecture || adapter?.vendor || null;
  }
  const gl = canvas.getContext("webgl2");
  return gl ? String(gl.getParameter(gl.RENDERER)) : null;
}

export function capture(
  request: VfxRequest,
  file: string,
  assets: readonly string[],
  recipes: ParticleEffectsInput | undefined,
  subjects: Record<string, VfxSubject> | undefined,
  project: Pick<StageOptions, "game" | "navigation3D" | "tables">,
): Promise<VfxReport> {
  return runEditorPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { width, height, seed, quality, trace, particle, times } = request;
        const surface = document.createElement("canvas");
        const web = yield* createPlatform(document.body, assets);
        // A capture owns its pixel grid. A late host resize or Retina scale must never resize it.
        const viewport = { ...web.getViewport(), width, height, devicePixelRatio: 1 };
        const platform = Object.assign(Object.create(web) as typeof web, {
          getViewport: () => viewport,
          onResize: () => () => {},
        });
        const doc = readVfx(JSON.parse(yield* platform.fetchText(file)), file);
        const subject = subjects?.[file];
        const layers = [...doc.layers.map((layer) => layer.id), ...(subject?.contributions ?? [])];
        if (new Set(layers).size !== layers.length)
          throw new Error(file + ": subject contributions must have distinct layer IDs");
        for (const id of request.layers ?? [])
          if (!layers.includes(id)) throw new Error("Unknown layer " + id);
        const selected = doc.layers.find((layer) => layer.id === particle?.layer);
        if (
          particle &&
          (!selected ||
            !("program" in selected.source) ||
            particle.copy >= (selected.placement?.count ?? 1))
        )
          throw new Error("Expected a program layer and copy for particle inspection");
        if (request.camera && doc.space !== "spatial")
          throw new Error("A 3D camera requires a spatial effect");
        const muted = new Set(
          layers.filter((id) => request.layers && !request.layers.includes(id)),
        );
        const requested = layers.filter((id) => !muted.has(id));
        const stage = yield* createVfxStage(platform, surface, doc.space, file, recipes, subject, {
          ...request,
          ...project,
        });
        const play = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: (signal) => stage.prepare(doc, seed, quality, signal, trace),
            catch: (cause) => cause,
          }),
          (play) => Effect.sync(() => play.cancel()),
        );
        const frames: VfxFrame[] = [];
        const trajectory: VfxReport["trajectory"] = [];
        let prior = -1,
          seen = false,
          bytes = 0;
        const limit = request.maxOutputBytes ?? 48 * 1024 * 1024;
        function draw(time: number, measure: boolean) {
          const contributions = stage.draw(play, time, muted, measure);
          if (particle) {
            const point = play.particle(particle);
            if (point) {
              seen = true;
              trajectory.push({ time, position: point.position });
            }
          }
          return contributions;
        }
        for (const time of times) {
          if (particle || doc.space === "planar") {
            let tick = prior < 0 ? 0 : Math.floor(prior * 60 + 1e-9) + 1;
            while (tick / 60 < time) draw(tick++ / 60, false);
          }
          const contributions = draw(time, true);
          prior = time;
          if (!stage.present() || stage.render.pending)
            throw new Error("Device unavailable or frame incomplete at " + time + "s");
          const sample = play.current;
          const coverage = frameCoverage(
            requested,
            sample,
            stage.render.backend,
            subject,
            contributions,
          );
          const frame: VfxFrame = {
            time,
            sample,
            rendered: !!request.rendered && coverage.layers.length > 0,
            cost: stage.evidence(),
            ...coverage,
          };
          if (particle) {
            if (frame.sample.costs.find((c) => c.id === particle.layer)?.execution === "compute")
              throw new Error("Logical particle inspection requires CPU execution");
            frame.particle = play.particle(particle) ?? { state: seen ? "expired" : "absent" };
          }
          if (request.rendered) {
            if (surface.width !== width || surface.height !== height)
              throw new Error(
                `Expected ${width}×${height} pixels, captured ${surface.width}×${surface.height}`,
              );
            const png = surface.toDataURL("image/png");
            if (!png.startsWith("data:image/png;base64,"))
              throw new Error("PNG capture unavailable");
            frame.png = png.slice(png.indexOf(",") + 1);
          }
          bytes += new TextEncoder().encode(JSON.stringify(frame)).length;
          if (bytes > limit) throw new Error("Output byte limit exceeded");
          frames.push(frame);
        }
        return {
          sourceRevisions: play.sourceRevisions,
          frames,
          trajectory,
          coverage: {
            samples: frames.length,
            rendered: frames.filter((frame) => frame.rendered).length,
            layers: requested.filter((id) => frames.some((frame) => frame.layers.includes(id))),
          },
          capabilities: {
            backend: stage.render.backend,
            device: {
              host: navigator.userAgent,
              renderer: rendererName(stage.canvas, stage.render.backend),
            },
            particleLimit: DEFAULT_BUDGETS[stage.render.quality],
            limits: effectLimits[stage.render.quality],
            hitTest: !!subject?.hit,
            contributions: subject?.contributions ?? [],
            bakeable: subject?.bakeable ?? [],
          },
          unavailable: [
            ...new Set(
              frames.flatMap((frame) =>
                Object.entries(frame.omitted).map(([id, reason]) => id + ": " + reason),
              ),
            ),
            ...(frames.some((frame) => frame.cost.gpuMs === null) ? ["GPU timing"] : []),
            "measured overdraw",
            "per-layer share of shared draws",
          ],
        };
      }),
    ),
  );
}
