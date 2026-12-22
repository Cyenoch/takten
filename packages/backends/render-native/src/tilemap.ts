import { Assets, type AssetsApi } from "@takten/assets";
import { CurrentApp, Time, type Plugin } from "@takten/core";
import { entitySlot, Read, type EntityId, type World } from "@takten/ecs";
import { mat2d, type Rect } from "@takten/math";
import { BlendMode, Material, Render, type View2D } from "@takten/render";
import {
  CHUNK_SIZE,
  EMPTY,
  FLIP_X,
  FLIP_Y,
  TileLayer,
  Tilemaps,
  TRANSPOSE,
  type PresentationTileLayer,
  type TilemapsApi,
} from "@takten/tilemap";
import { DrawnTransforms, GlobalTransform2D, PrevGlobalTransform2D } from "@takten/transform";
import { Effect, Layer } from "effect";

import type { NativeContributor, NativeRender } from "./backend";
import { BUILTIN_SHADER_ADDITIVE, BUILTIN_SHADER_BATCH, type NativeBatchBuffer } from "./batch";

const ALL_BOUNDS: Rect = { x: -1e7, y: -1e7, width: 2e7, height: 2e7 };

function createWorldTilemapContributor(
  render: NativeRender,
  tilemaps: TilemapsApi,
  assets: AssetsApi,
  world: World,
  isPresentation: boolean,
  getTime: () => number,
): NativeContributor {
  const q = world.query(Read(TileLayer), Read(GlobalTransform2D), Read(PrevGlobalTransform2D));
  const [tl, global, prev] = q.cursors;
  const materials = world.query(Read(Material));
  const blendField = world.field(Material, "blend");
  const drawn = new DrawnTransforms(world);
  const m = mat2d.identity();
  const visKind = isPresentation ? ("presentation" as const) : undefined;
  const tieOffset = isPresentation ? 0x280000 : 0x080000;
  const texHandles = new Map<string, number>();

  const handleOf = (path: string): number => {
    let h = texHandles.get(path);
    if (h === undefined) {
      h = assets.byPath("texture", path);
      texHandles.set(path, h);
    }
    return h;
  };

  return {
    collect(alpha, _realDt, emit) {
      const hasMats = materials.count() > 0;
      const now = getTime();
      for (let i = 0, n = q.count(); i < n; i++) {
        const entity: EntityId = q.seek(i);
        if (!render.isEntityVisible(entity, visKind)) continue;
        if (!tl.visible || tl.alpha <= 0) continue;

        const layerData: PresentationTileLayer | undefined = isPresentation
          ? tilemaps.tryPresentationLayer(entity)
          : tilemaps.tryLayer(entity);
        if (!layerData) continue;

        drawn.between(m, entity, prev, global, alpha);
        const mA = m.a;
        const mB = m.b;
        const mC = m.c;
        const mD = m.d;
        const mTx = m.tx;
        const mTy = m.ty;
        const layerIdx = tl.layer;
        const zIndex = tl.zIndex;
        const layerTint = tl.tint;
        const layerAlpha = tl.alpha;
        const additive =
          hasMats && blendField.has(entity) && blendField.get(entity) === BlendMode.Add;
        const shaderId = additive ? BUILTIN_SHADER_ADDITIVE : BUILTIN_SHADER_BATCH;
        const addTag = additive ? 1 : 0;

        emit({
          layer: layerIdx,
          zIndex,
          ySort: 0,
          tie: tieOffset + entitySlot(entity),
          emit: (batch: NativeBatchBuffer, _render: NativeRender, view: View2D | undefined) => {
            const { tileset } = layerData;
            const grid = tileset.grid;
            const bounds: Rect = view
              ? visibleWorldRect(view, mA, mB, mC, mD, mTx, mTy)
              : ALL_BOUNDS;
            const chunks = layerData.chunksIn(bounds);
            const lr = ((layerTint >>> 16) & 0xff) / 255;
            const lg = ((layerTint >>> 8) & 0xff) / 255;
            const lb = (layerTint & 0xff) / 255;

            const cellPos = { x: 0, y: 0 };
            for (let ci = 0; ci < chunks.length; ci++) {
              const chunk = chunks[ci]!;
              const baseX = chunk.cx * CHUNK_SIZE;
              const baseY = chunk.cy * CHUNK_SIZE;
              const cells = chunk.cells;
              for (let row = 0; row < CHUNK_SIZE; row++) {
                const rowOff = row * CHUNK_SIZE;
                for (let col = 0; col < CHUNK_SIZE; col++) {
                  const cell = cells[rowOff + col]!;
                  if (cell === EMPTY) continue;
                  const tile = tileset.tile(cell);
                  if (!tile || !tile.source.texture) continue;
                  const tex = render.resolveTexture(handleOf(tile.source.texture));
                  if (!tex || tex.width <= 0 || tex.height <= 0) continue;

                  const frame = tile.frame;
                  let fx = frame.x;
                  let fy = frame.y;
                  if (tile.animation && tile.animation.ends.length > 0) {
                    const total = tile.animation.ends[tile.animation.ends.length - 1]!;
                    if (total > 0) {
                      const t = ((now % total) + total) % total;
                      let fi = 0;
                      while (fi < tile.animation.ends.length - 1 && t >= tile.animation.ends[fi]!) {
                        fi++;
                      }
                      const off = tile.animation.offsets[fi];
                      if (off) {
                        fx += off[0];
                        fy += off[1];
                      }
                    }
                  }

                  grid.cellToLocal(cellPos, baseX + col, baseY + row);
                  const ox = cellPos.x + tile.offsetX;
                  const oy = cellPos.y + tile.offsetY;

                  const transform = tile.transform ^ ((cell >>> 29) & 7);
                  const flipX = (transform & FLIP_X) !== 0;
                  const flipY = (transform & FLIP_Y) !== 0;
                  const transposed = (transform & TRANSPOSE) !== 0;
                  const drawW = transposed ? frame.height : frame.width;
                  const drawH = transposed ? frame.width : frame.height;

                  const uSpan = tex.u1 - tex.u0;
                  const vSpan = tex.v1 - tex.v0;
                  const halfX = Math.min(0.5, frame.width * 0.5);
                  const halfY = Math.min(0.5, frame.height * 0.5);
                  const uMin = tex.u0 + ((fx + halfX) / tex.width) * uSpan;
                  const vMin = tex.v0 + ((fy + halfY) / tex.height) * vSpan;
                  const uMax = tex.u0 + ((fx + frame.width - halfX) / tex.width) * uSpan;
                  const vMax = tex.v0 + ((fy + frame.height - halfY) / tex.height) * vSpan;

                  const uA = flipX ? uMax : uMin;
                  const uB = flipX ? uMin : uMax;
                  const vA = flipY ? vMax : vMin;
                  const vB = flipY ? vMin : vMax;

                  const u0 = uA;
                  const v0 = vA;
                  const u1 = transposed ? uA : uB;
                  const v1 = transposed ? vB : vA;
                  const u2 = uB;
                  const v2 = vB;
                  const u3 = transposed ? uB : uA;
                  const v3 = transposed ? vA : vB;

                  const tc = tile.tint >>> 0;
                  const r = lr * (((tc >>> 24) & 0xff) / 255);
                  const g = lg * (((tc >>> 16) & 0xff) / 255);
                  const b = lb * (((tc >>> 8) & 0xff) / 255);
                  const a = layerAlpha * ((tc & 0xff) / 255);
                  if (a <= 0) continue;

                  const x0 = ox;
                  const y0 = oy;
                  const x1 = ox + drawW;
                  const y1 = oy + drawH;

                  batch.pushQuad(
                    mA * x0 + mC * y0 + mTx,
                    mB * x0 + mD * y0 + mTy,
                    mA * x1 + mC * y0 + mTx,
                    mB * x1 + mD * y0 + mTy,
                    mA * x1 + mC * y1 + mTx,
                    mB * x1 + mD * y1 + mTy,
                    mA * x0 + mC * y1 + mTx,
                    mB * x0 + mD * y1 + mTy,
                    u0,
                    v0,
                    u1,
                    v1,
                    u2,
                    v2,
                    u3,
                    v3,
                    r,
                    g,
                    b,
                    a,
                    shaderId,
                    tex.texId,
                    0,
                    addTag,
                  );
                }
              }
            }
          },
        });
      }
    },
  };
}

export function visibleWorldRect(
  view: View2D,
  mA: number,
  mB: number,
  mC: number,
  mD: number,
  mTx: number,
  mTy: number,
): Rect {
  const vm = view.matrix;
  // Combine view * layer transform and invert to map viewport corners into tilemap local space.
  const a = vm.a * mA + vm.c * mB;
  const b = vm.b * mA + vm.d * mB;
  const c = vm.a * mC + vm.c * mD;
  const d = vm.b * mC + vm.d * mD;
  const tx = vm.a * mTx + vm.c * mTy + vm.tx;
  const ty = vm.b * mTx + vm.d * mTy + vm.ty;
  const det = a * d - b * c;
  if (Math.abs(det) < 1e-8) return ALL_BOUNDS;
  const inv = 1 / det;
  const vx = view.viewport.x;
  const vy = view.viewport.y;
  const vw = view.viewport.width;
  const vh = view.viewport.height;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const corners = [
    [vx, vy],
    [vx + vw, vy],
    [vx + vw, vy + vh],
    [vx, vy + vh],
  ] as const;
  for (const [sx, sy] of corners) {
    const dx = sx - tx;
    const dy = sy - ty;
    const lx = (d * dx - c * dy) * inv;
    const ly = (-b * dx + a * dy) * inv;
    if (lx < minX) minX = lx;
    if (ly < minY) minY = ly;
    if (lx > maxX) maxX = lx;
    if (ly > maxY) maxY = ly;
  }
  const pad = 256;
  return {
    x: minX - pad,
    y: minY - pad,
    width: maxX - minX + pad * 2,
    height: maxY - minY + pad * 2,
  };
}

/** Draws `@takten/tilemap` layers on `@takten/render-native`. */
export function nativeTilemap(): Plugin<never, Assets | Render | Tilemaps> {
  return {
    name: "render-native.tilemap",
    requires: ["render", "tilemap"],
    build(b) {
      b.layer(
        Layer.effectDiscard(
          Effect.gen(function* () {
            const app = yield* CurrentApp;
            const render = (yield* Render) as NativeRender;
            const tilemaps = yield* Tilemaps;
            const assets = yield* Assets;
            const getTime = () => app.world.resource(Time).elapsed;
            const disposers: (() => void)[] = [];
            disposers.push(
              render.addContributor(
                createWorldTilemapContributor(render, tilemaps, assets, app.world, false, getTime),
              ),
            );
            if (app.hasPresentation) {
              disposers.push(
                render.addContributor(
                  createWorldTilemapContributor(
                    render,
                    tilemaps,
                    assets,
                    app.presentation,
                    true,
                    getTime,
                  ),
                ),
              );
            }
            yield* Effect.addFinalizer(() => Effect.sync(() => disposers.forEach((d) => d())));
          }),
        ),
      );
    },
  };
}
