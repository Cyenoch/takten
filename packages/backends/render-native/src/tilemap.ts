import { Assets, type AssetsApi } from "@takten/assets";
import { CurrentApp, Time, type Plugin } from "@takten/core";
import { Read, type EntityId, type World } from "@takten/ecs";
import { mat2d, type Rect } from "@takten/math";
import { BlendMode, Material, Render, showsLayer, SortOrigin, type View2D } from "@takten/render";
import {
  cellRandom,
  CHUNK_SIZE,
  EMPTY,
  FLIP_X,
  FLIP_Y,
  MAX_ANIMATION_SLOTS,
  TileLayer,
  Tilemaps,
  TRANSPOSE,
  type PresentationTileLayer,
  type TileChunk,
  type TilemapsApi,
  type TileSet,
} from "@takten/tilemap";
import { DrawnTransforms, GlobalTransform2D, PrevGlobalTransform2D } from "@takten/transform";
import { Effect, Layer } from "effect";

import { entityDrawOrder, type NativeContributor, type NativeRender } from "./backend";
import { BUILTIN_SHADER_ADDITIVE, BUILTIN_SHADER_BATCH, type NativeBatchBuffer } from "./batch";

const ALL_BOUNDS: Rect = { x: -1e7, y: -1e7, width: 2e7, height: 2e7 };

// Pixi truncates the combined layer color to bytes before applying the tile tint.
function layerChannel(source: number, component: number): number {
  return Math.floor(((source & 0xff) * (component & 0xff)) / 255) / 255;
}

interface TileRun {
  readonly chunk: TileChunk;
  readonly indices: number[];
}

const tileDepth = new WeakMap<TileSet, boolean>();

function hasTileDepth(tileset: TileSet): boolean {
  const known = tileDepth.get(tileset);
  if (known !== undefined) return known;
  const found = Object.values(tileset.def.sources).some((source) =>
    Object.values(source.tiles ?? {}).some(
      (tile) => tile.zIndex || Object.values(tile.alternatives ?? {}).some((alt) => alt.zIndex),
    ),
  );
  tileDepth.set(tileset, found);
  return found;
}

interface ChunkDepths {
  readonly version: number;
  readonly tileset: TileSet;
  readonly ySort: boolean;
  readonly runs: Map<number, TileRun>;
}

function indexChunk(chunk: TileChunk, tileset: TileSet, ySort: boolean): ChunkDepths {
  const runs = new Map<number, TileRun>();
  const center = { x: 0, y: 0 };
  const baseX = chunk.cx * CHUNK_SIZE;
  const baseY = chunk.cy * CHUNK_SIZE;
  for (let i = 0; i < chunk.cells.length; i++) {
    const cell = chunk.cells[i]!;
    if (cell === EMPTY) continue;
    const tile = tileset.tile(cell);
    if (!tile.source.texture) continue;
    let depth = tile.zIndex;
    if (ySort) {
      tileset.grid.cellToLocal(
        center,
        baseX + (i % CHUNK_SIZE),
        baseY + Math.floor(i / CHUNK_SIZE),
      );
      depth = center.y + tile.ySortOffset + tile.zIndex;
    }
    let run = runs.get(depth);
    if (!run) {
      run = { chunk, indices: [] };
      runs.set(depth, run);
    }
    run.indices.push(i);
  }
  return { version: chunk.version, tileset, ySort, runs };
}

function createWorldTilemapContributor(
  render: NativeRender,
  tilemaps: TilemapsApi,
  assets: AssetsApi,
  world: World,
  isPresentation: boolean,
): NativeContributor {
  const q = world.query(Read(TileLayer), Read(GlobalTransform2D), Read(PrevGlobalTransform2D));
  const [tl, global, prev] = q.cursors;
  const materials = world.query(Read(Material));
  const blendField = world.field(Material, "blend");
  const drawn = new DrawnTransforms(world);
  const m = mat2d.identity();
  const visKind = isPresentation ? ("presentation" as const) : undefined;
  const sortOrigin = world.field(SortOrigin, "offsetY");
  const depths = new WeakMap<TileChunk, ChunkDepths>();
  const animationBuffers = new WeakMap<TileSet, Float32Array>();
  const texHandles = new Map<string, number>();
  const screenMatrix = mat2d.identity();

  const handleOf = (path: string): number => {
    let h = texHandles.get(path);
    if (h === undefined) {
      h = assets.byPath("texture", path);
      texHandles.set(path, h);
    }
    return h;
  };

  return {
    collect(alpha, _realDt, emit, views) {
      const hasMats = materials.count() > 0;
      const { step, dt } = world.resource(Time);
      const now = (step + alpha) * dt;
      for (let i = 0, n = q.count(); i < n; i++) {
        const entity: EntityId = q.seek(i);
        if (!render.isEntityVisible(entity, visKind)) continue;
        if (!tl.visible || !(tl.alpha > 0)) continue;

        const layerData: PresentationTileLayer | undefined = isPresentation
          ? tilemaps.tryPresentationLayer(entity)
          : tilemaps.tryLayer(entity);
        if (!layerData?.source.visible) continue;
        const { offsetX, offsetY, tint, ySort } = layerData.source;
        const { tileset } = layerData;
        const layer = tl.layer;
        const def = render.layers.defs[layer];
        const screen = def?.space === "screen";
        if (screen && render.screenLayersHidden) continue;
        const layerAlpha = Math.floor(Math.min(tl.alpha, 1) * (tint & 0xff)) / 255;
        if (layerAlpha === 0) continue;
        const lr = layerChannel(tint >>> 24, tl.tint >>> 16);
        const lg = layerChannel(tint >>> 16, tl.tint >>> 8);
        const lb = layerChannel(tint >>> 8, tl.tint);

        drawn.between(m, entity, prev, global, alpha);
        const mA = m.a;
        const mB = m.b;
        const mC = m.c;
        const mD = m.d;
        if (mA * mD === mB * mC) continue;
        const mTx = m.tx + (mA * offsetX + mC * offsetY);
        const mTy = m.ty + (mB * offsetX + mD * offsetY);
        const additive =
          hasMats && blendField.has(entity) && blendField.get(entity) === BlendMode.Add;
        const shaderId = additive ? BUILTIN_SHADER_ADDITIVE : BUILTIN_SHADER_BATCH;
        const addTag = additive ? 1 : 0;

        const zIndex = layerData.source.zIndex + tl.zIndex;
        const tie = entityDrawOrder(entity, isPresentation);
        const line =
          def?.sort === "y" ? m.ty + (sortOrigin.has(entity) ? sortOrigin.get(entity) * mD : 0) : 0;
        const grid = tileset.grid;
        let animationOffsets = animationBuffers.get(tileset);
        if (tileset.animations.length) {
          if (!animationOffsets) {
            animationOffsets = new Float32Array(2 * MAX_ANIMATION_SLOTS);
            animationBuffers.set(tileset, animationOffsets);
          }
          tileset.animationOffsets(now, animationOffsets);
        }
        const cellPos = { x: 0, y: 0 };
        const drawChunk = (
          batch: NativeBatchBuffer,
          chunk: TileChunk,
          indices?: readonly number[],
        ) => {
          const baseX = chunk.cx * CHUNK_SIZE;
          const baseY = chunk.cy * CHUNK_SIZE;
          const cells = chunk.cells;
          const count = indices?.length ?? cells.length;
          for (let j = 0; j < count; j++) {
            const i = indices ? indices[j]! : j;
            const cell = cells[i]!;
            if (cell === EMPTY) continue;
            const tile = tileset.tile(cell);
            if (!tile.source.texture) continue;
            const tex = render.resolveTexture(handleOf(tile.source.texture));
            if (!tex || tex.width <= 0 || tex.height <= 0) continue;

            const x = baseX + (i % CHUNK_SIZE);
            const y = baseY + Math.floor(i / CHUNK_SIZE);
            const { frame, animation } = tile;
            let fx = frame.x;
            let fy = frame.y;
            if (animation && animationOffsets) {
              const phase =
                animation.slots === 1 ? 0 : Math.floor(cellRandom(0, x, y) * animation.slots);
              const index = 2 * (animation.slot + phase);
              fx += animationOffsets[index]!;
              fy += animationOffsets[index + 1]!;
            }

            grid.cellToLocal(cellPos, x, y);
            const centerX = cellPos.x + tile.offsetX;
            const centerY = cellPos.y + tile.offsetY;

            const transform = tileset.transformOf(cell);
            const transposed = (transform & TRANSPOSE) !== 0;
            // Inverse sampling undoes the screen-space flips before swapping axes.
            const flipU = (transform & (transposed ? FLIP_Y : FLIP_X)) !== 0;
            const flipV = (transform & (transposed ? FLIP_X : FLIP_Y)) !== 0;
            const halfWidth = (transposed ? frame.height : frame.width) / 2;
            const halfHeight = (transposed ? frame.width : frame.height) / 2;

            const uSpan = tex.u1 - tex.u0;
            const vSpan = tex.v1 - tex.v0;
            const halfX = Math.min(0.5, frame.width * 0.5);
            const halfY = Math.min(0.5, frame.height * 0.5);
            const uMin = tex.u0 + ((fx + halfX) / tex.width) * uSpan;
            const vMin = tex.v0 + ((fy + halfY) / tex.height) * vSpan;
            const uMax = tex.u0 + ((fx + frame.width - halfX) / tex.width) * uSpan;
            const vMax = tex.v0 + ((fy + frame.height - halfY) / tex.height) * vSpan;

            const u0 = flipU ? uMax : uMin;
            const v0 = flipV ? vMax : vMin;
            const u2 = flipU ? uMin : uMax;
            const v2 = flipV ? vMin : vMax;

            const tc = tile.tint >>> 0;
            const r = lr * (((tc >>> 24) & 0xff) / 255);
            const g = lg * (((tc >>> 16) & 0xff) / 255);
            const b = lb * (((tc >>> 8) & 0xff) / 255);
            const a = layerAlpha * ((tc & 0xff) / 255);
            if (a <= 0) continue;

            const x0 = centerX - halfWidth;
            const y0 = centerY - halfHeight;
            const x1 = centerX + halfWidth;
            const y1 = centerY + halfHeight;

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
              transposed ? u0 : u2,
              transposed ? v2 : v0,
              u2,
              v2,
              transposed ? u2 : u0,
              transposed ? v0 : v2,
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
        };
        const visibleChunks = (view: View2D | undefined) => {
          const { width, height } = render.size;
          const camera = view ?? { matrix: screenMatrix, viewport: { x: 0, y: 0, width, height } };
          return layerData.chunksIn(
            visibleWorldRect(camera, mA, mB, mC, mD, mTx, mTy, tileset.reach),
          );
        };

        if (!ySort && !hasTileDepth(tileset)) {
          emit({
            layer,
            zIndex,
            ySort: line,
            tie,
            emit(batch, _render, view) {
              for (const chunk of visibleChunks(view)) drawChunk(batch, chunk);
            },
          });
          continue;
        }

        // The global sort runs once, but each camera can see a different set of chunks.
        const byView = new Map<View2D | undefined, Map<number, TileRun[]>>();
        const visibleDepths = new Set<number>();
        const collectView = (view: View2D | undefined) => {
          if (byView.has(view)) return;
          const groups = new Map<number, TileRun[]>();
          byView.set(view, groups);
          for (const chunk of visibleChunks(view)) {
            let cached = depths.get(chunk);
            if (
              cached?.version !== chunk.version ||
              cached.tileset !== tileset ||
              cached.ySort !== ySort
            ) {
              cached = indexChunk(chunk, tileset, ySort);
              depths.set(chunk, cached);
            }
            for (const [depth, run] of cached.runs) {
              let runs = groups.get(depth);
              if (!runs) {
                runs = [];
                groups.set(depth, runs);
                visibleDepths.add(depth);
              }
              runs.push(run);
            }
          }
        };
        if (screen) {
          collectView(undefined);
        } else {
          for (const view of views) {
            if (view.kind === "2d" && showsLayer(view, layer)) collectView(view);
          }
        }
        // The stable world sort preserves local depth when projected rows tie.
        const ordered = ySort ? [...visibleDepths].sort((a, b) => a - b) : visibleDepths;
        for (const depth of ordered) {
          emit({
            layer,
            zIndex: ySort ? zIndex : zIndex + depth,
            ySort: ySort && def?.sort === "y" ? mTy + mD * depth : line,
            tie,
            emit(batch, _render, view) {
              const runs = byView.get(view)?.get(depth);
              if (!runs) return;
              for (const run of runs) drawChunk(batch, run.chunk, run.indices);
            },
          });
        }
      }
    },
  };
}

export function visibleWorldRect(
  view: Pick<View2D, "matrix" | "viewport">,
  mA: number,
  mB: number,
  mC: number,
  mD: number,
  mTx: number,
  mTy: number,
  pad: number,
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
            const disposers: (() => void)[] = [];
            disposers.push(
              render.addContributor(
                createWorldTilemapContributor(render, tilemaps, assets, app.world, false),
              ),
            );
            if (app.hasPresentation) {
              disposers.push(
                render.addContributor(
                  createWorldTilemapContributor(render, tilemaps, assets, app.presentation, true),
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
