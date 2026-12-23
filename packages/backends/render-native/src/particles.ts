import { Assets } from "@takten/assets";
import type { Plugin } from "@takten/core";
import { entitySlot, NULL_ENTITY } from "@takten/ecs";
import { particleLook, Particles, type ParticleLook, type ParticleView } from "@takten/particles";
import { BlendMode, Render } from "@takten/render";
import { Effect, Layer } from "effect";

import type { NativeContributor, NativeRender, NativeTextureEntry } from "./backend";
import { BUILTIN_SHADER_ADDITIVE, BUILTIN_SHADER_BATCH, WHITE_TEX_ID } from "./batch";

const DEFAULT_WHITE_TEX: NativeTextureEntry = {
  texId: WHITE_TEX_ID,
  width: 8,
  height: 8,
  frameWidth: 8,
  frameHeight: 8,
  trimX: 0,
  trimY: 0,
  u0: 0,
  v0: 0,
  u1: 1,
  v1: 1,
  pageWidth: 1,
  pageHeight: 1,
};
const UNIT_QUAD = { ...DEFAULT_WHITE_TEX, width: 1, height: 1, frameWidth: 1, frameHeight: 1 };

/** Draws `@takten/particles` emitters and bursts on `@takten/render-native`. */
export function nativeParticles(): Plugin<never, Assets | Particles | Render> {
  return {
    name: "render-native.particles",
    requires: ["render", "particles"],
    build(b) {
      b.layer(
        Layer.effectDiscard(
          Effect.gen(function* () {
            const render = (yield* Render) as NativeRender;
            const particles = yield* Particles;
            const assets = yield* Assets;
            const look: ParticleLook = {
              x: 0,
              y: 0,
              rotation: 0,
              scaleX: 1,
              scaleY: 1,
              color: 0xffffffff,
              frame: 0,
            };
            const handleCache = new Map<string, number>();
            const handleOf = (path: string): number => {
              let h = handleCache.get(path);
              if (h === undefined) {
                h = assets.byPath("texture", path);
                handleCache.set(path, h);
              }
              return h;
            };

            const contributor: NativeContributor = {
              collect(_alpha, _realDt, emit) {
                const views: readonly ParticleView[] = particles.views;
                for (let vi = 0; vi < views.length; vi++) {
                  const view = views[vi]!;
                  if (!view.visible || view.count <= 0 || view.alpha <= 0) continue;
                  const effect = "effect" in view ? view.effect : undefined;
                  const additive = effect?.blend === BlendMode.Add;
                  const shaderId = additive ? BUILTIN_SHADER_ADDITIVE : BUILTIN_SHADER_BATCH;
                  const addTag = additive ? 1 : 0;
                  const tie =
                    0x300000 + (view.entity !== NULL_ENTITY ? entitySlot(view.entity) : vi);
                  const capturedView = view;

                  emit({
                    layer: view.layer,
                    zIndex: view.zIndex,
                    ySort: 0,
                    tie,
                    emit: (batch) => {
                      const m = capturedView.matrix;
                      const moved = !(
                        m.a === 1 &&
                        m.b === 0 &&
                        m.c === 0 &&
                        m.d === 1 &&
                        m.tx === 0 &&
                        m.ty === 0
                      );
                      const vr = ((capturedView.tint >>> 16) & 0xff) / 255;
                      const vg = ((capturedView.tint >>> 8) & 0xff) / 255;
                      const vb = (capturedView.tint & 0xff) / 255;
                      const va = capturedView.alpha;

                      for (let i = 0; i < capturedView.count; i++) {
                        particleLook(look, capturedView, i);
                        const path = effect?.textures[look.frame];
                        const tex =
                          path !== undefined
                            ? (render.resolveTexture(handleOf(path)) ?? DEFAULT_WHITE_TEX)
                            : effect
                              ? DEFAULT_WHITE_TEX
                              : UNIT_QUAD;

                        const ox = tex.trimX - tex.width * 0.5;
                        const oy = tex.trimY - tex.height * 0.5;
                        const l = ox * look.scaleX;
                        const r = (ox + tex.frameWidth) * look.scaleX;
                        const t = oy * look.scaleY;
                        const bt = (oy + tex.frameHeight) * look.scaleY;
                        const cos = Math.cos(look.rotation);
                        const sin = Math.sin(look.rotation);

                        let x0 = look.x + l * cos - t * sin;
                        let y0 = look.y + l * sin + t * cos;
                        let x1 = look.x + r * cos - t * sin;
                        let y1 = look.y + r * sin + t * cos;
                        let x2 = look.x + r * cos - bt * sin;
                        let y2 = look.y + r * sin + bt * cos;
                        let x3 = look.x + l * cos - bt * sin;
                        let y3 = look.y + l * sin + bt * cos;

                        if (moved) {
                          const nx0 = m.a * x0 + m.c * y0 + m.tx;
                          const ny0 = m.b * x0 + m.d * y0 + m.ty;
                          const nx1 = m.a * x1 + m.c * y1 + m.tx;
                          const ny1 = m.b * x1 + m.d * y1 + m.ty;
                          const nx2 = m.a * x2 + m.c * y2 + m.tx;
                          const ny2 = m.b * x2 + m.d * y2 + m.ty;
                          const nx3 = m.a * x3 + m.c * y3 + m.tx;
                          const ny3 = m.b * x3 + m.d * y3 + m.ty;
                          x0 = nx0;
                          y0 = ny0;
                          x1 = nx1;
                          y1 = ny1;
                          x2 = nx2;
                          y2 = ny2;
                          x3 = nx3;
                          y3 = ny3;
                        }

                        const col = look.color >>> 0;
                        const cr = (((col >>> 24) & 0xff) / 255) * vr;
                        const cg = (((col >>> 16) & 0xff) / 255) * vg;
                        const cb = (((col >>> 8) & 0xff) / 255) * vb;
                        const ca = ((col & 0xff) / 255) * va;
                        if (ca <= 0) continue;

                        batch.pushQuad(
                          x0,
                          y0,
                          x1,
                          y1,
                          x2,
                          y2,
                          x3,
                          y3,
                          tex.u0,
                          tex.v0,
                          tex.u1,
                          tex.v0,
                          tex.u1,
                          tex.v1,
                          tex.u0,
                          tex.v1,
                          cr,
                          cg,
                          cb,
                          ca,
                          shaderId,
                          tex.texId,
                          0,
                          addTag,
                        );
                      }
                    },
                  });
                }
              },
            };

            const dispose = render.addContributor(contributor);
            yield* Effect.addFinalizer(() => Effect.sync(dispose));
          }),
        ),
      );
    },
  };
}
