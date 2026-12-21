import { entitySlot, Read, type EntityId, type ReadonlyCursor, type World } from "@takten/ecs";
import { CurrentApp, Time, type Plugin } from "@takten/core";
import { mat2d } from "@takten/math";
import {
  BlendMode,
  Material,
  MeshWriter,
  readShaderParamsInto,
  Render,
  shaderParamSize,
  TextureWrap,
  type MeshData,
} from "@takten/render";
import {
  buildLine,
  buildPolygon,
  INSTANCE_STRIDE,
  InstancedMesh2D,
  Line2D,
  Mesh2D,
  Polygon2D,
  Primitive2D,
  primitiveMesh,
  Shapes,
  type ShapesApi,
} from "@takten/shapes";
import { DrawnTransforms, GlobalTransform2D, PrevGlobalTransform2D } from "@takten/transform";
import { Effect, Layer } from "effect";

import type { NativeContributor, NativeDrawItem, NativeRender } from "./backend";
import {
  BUILTIN_SHADER_ADDITIVE,
  BUILTIN_SHADER_BATCH,
  WHITE_TEX_ID,
  type NativeBatchBuffer,
} from "./batch";

type ShapeDef = typeof Polygon2D | typeof Line2D | typeof Primitive2D | typeof Mesh2D;
type DrawnCursor = Pick<
  ReadonlyCursor<(typeof Mesh2D)["schema"]>,
  "texture" | "tint" | "alpha" | "layer" | "zIndex" | "visible"
>;

function createWorldShapesContributor(
  render: NativeRender,
  shapes: ShapesApi,
  world: World,
  isPresentation: boolean,
): NativeContributor {
  const centredRectCache = new Map<string, MeshData>();
  const centredRect = (width: number, height: number): MeshData => {
    const key = `${width}x${height}`;
    let mesh = centredRectCache.get(key);
    if (!mesh) {
      const w = new MeshWriter();
      w.rect(-width / 2, -height / 2, width / 2, height / 2, 0, 0, 1, 1);
      mesh = w.build();
      centredRectCache.set(key, mesh);
    }
    return mesh;
  };
  const drawn = new DrawnTransforms(world);
  const m = mat2d.identity();
  const visKind = isPresentation ? ("presentation" as const) : undefined;
  const tieOffset = isPresentation ? 0x200000 : 0x050000;

  const qPoly = world.query(Read(Polygon2D), Read(GlobalTransform2D), Read(PrevGlobalTransform2D));
  const qLine = world.query(Read(Line2D), Read(GlobalTransform2D), Read(PrevGlobalTransform2D));
  const qPrim = world.query(
    Read(Primitive2D),
    Read(GlobalTransform2D),
    Read(PrevGlobalTransform2D),
  );
  const qMesh = world.query(Read(Mesh2D), Read(GlobalTransform2D), Read(PrevGlobalTransform2D));
  const qInst = world.query(
    Read(InstancedMesh2D),
    Read(GlobalTransform2D),
    Read(PrevGlobalTransform2D),
  );
  const materials = world.query(Read(Material));
  const blendField = world.field(Material, "blend");
  const shaderField = world.field(Material, "shader");
  const mapField = world.field(Material, "map");
  let paramScratch = new Float32Array(256);

  const emitMesh = (
    batch: NativeBatchBuffer,
    mesh: MeshData,
    mA: number,
    mB: number,
    mC: number,
    mD: number,
    mTx: number,
    mTy: number,
    tint: number,
    alpha: number,
    texHandle: number,
    blend: number,
    custom?: {
      readonly shaderId: number;
      readonly mapHandle: number;
      readonly sizeW: number;
      readonly sizeH: number;
      readonly time: number;
      readonly params: Float32Array | undefined;
      readonly paramCount: number;
    },
  ) => {
    const resolved = texHandle === 0 ? undefined : render.resolveTexture(texHandle);
    const texId = resolved ? resolved.texId : WHITE_TEX_ID;

    // Multiply MeshData.color (0xRRGGBBAA) with component tint & alpha.
    const mc = mesh.color >>> 0;
    const cr = (((tint >>> 16) & 0xff) / 255) * (((mc >>> 24) & 0xff) / 255);
    const cg = (((tint >>> 8) & 0xff) / 255) * (((mc >>> 16) & 0xff) / 255);
    const cb = ((tint & 0xff) / 255) * (((mc >>> 8) & 0xff) / 255);
    const ca = alpha * ((mc & 0xff) / 255);

    if (custom) {
      const mapTex = custom.mapHandle !== 0 ? render.resolveTexture(custom.mapHandle) : undefined;
      render.bindCustomMaterial(
        batch,
        resolved,
        mapTex,
        TextureWrap.Clamp,
        TextureWrap.Clamp,
        0,
        custom.sizeW,
        custom.sizeH,
        custom.time,
        custom.params,
        custom.paramCount,
      );
      batch.pushMesh(
        mesh.positions,
        mesh.uvs,
        mesh.indices,
        mA,
        mB,
        mC,
        mD,
        mTx,
        mTy,
        cr,
        cg,
        cb,
        ca,
        custom.shaderId,
        texId,
        mesh.colors,
        0,
      );
      return;
    }

    const needsMaterial = blend === BlendMode.Multiply || blend === BlendMode.Screen;
    const additive = blend === BlendMode.Add;
    const shaderId = needsMaterial
      ? render.builtinMaterialShader(blend)
      : additive
        ? BUILTIN_SHADER_ADDITIVE
        : BUILTIN_SHADER_BATCH;
    const addTag = additive ? 1 : 0;

    if (needsMaterial) {
      render.bindCustomMaterial(
        batch,
        resolved,
        undefined,
        TextureWrap.Clamp,
        TextureWrap.Clamp,
        0,
        resolved?.width ?? 1,
        resolved?.height ?? 1,
        0,
      );
      batch.pushMesh(
        mesh.positions,
        mesh.uvs,
        mesh.indices,
        mA,
        mB,
        mC,
        mD,
        mTx,
        mTy,
        cr,
        cg,
        cb,
        ca,
        shaderId,
        texId,
        mesh.colors,
        0,
      );
      return;
    }

    let uvs: Float32Array | undefined = mesh.uvs;
    if (
      resolved &&
      (resolved.u0 !== 0 || resolved.v0 !== 0 || resolved.u1 !== 1 || resolved.v1 !== 1)
    ) {
      const uSpan = resolved.u1 - resolved.u0;
      const vSpan = resolved.v1 - resolved.v0;
      const remapped = new Float32Array(mesh.uvs.length);
      for (let i = 0; i < mesh.uvs.length; i += 2) {
        remapped[i] = resolved.u0 + mesh.uvs[i]! * uSpan;
        remapped[i + 1] = resolved.v0 + mesh.uvs[i + 1]! * vSpan;
      }
      uvs = remapped;
    }

    batch.pushMesh(
      mesh.positions,
      uvs,
      mesh.indices,
      mA,
      mB,
      mC,
      mD,
      mTx,
      mTy,
      cr,
      cg,
      cb,
      ca,
      shaderId,
      texId,
      mesh.colors,
      addTag,
    );
  };

  const collectKind = <D extends ShapeDef>(
    q: {
      readonly cursors: readonly [
        ReadonlyCursor<D["schema"]>,
        ReadonlyCursor<(typeof GlobalTransform2D)["schema"]>,
        ReadonlyCursor<(typeof PrevGlobalTransform2D)["schema"]>,
      ];
      count(): number;
      seek(i: number): EntityId;
    },
    alpha: number,
    emit: (item: NativeDrawItem) => void,
    build: (
      c: ReadonlyCursor<D["schema"]>,
      texSize: { readonly width: number; readonly height: number } | undefined,
    ) => MeshData | undefined,
  ) => {
    const [rawCursor, global, prev] = q.cursors;
    const cursor = rawCursor as ReadonlyCursor<D["schema"]> & DrawnCursor;
    const hasMats = materials.count() > 0;
    const elapsedTime = world.hasResource(Time)
      ? world.resource(Time).elapsed + alpha * render.app.stepDt
      : 0;
    for (let i = 0, n = q.count(); i < n; i++) {
      const entity = q.seek(i);
      if (!render.isEntityVisible(entity, visKind)) continue;
      if (!cursor.visible || cursor.alpha <= 0) continue;
      const blend = hasMats && blendField.has(entity) ? blendField.get(entity) : BlendMode.Normal;
      const customShaderHandle = hasMats && shaderField.has(entity) ? shaderField.get(entity) : 0;
      let custom:
        | {
            readonly shaderId: number;
            readonly mapHandle: number;
            readonly sizeW: number;
            readonly sizeH: number;
            readonly time: number;
            readonly params: Float32Array | undefined;
            readonly paramCount: number;
          }
        | undefined;
      const texHandle = cursor.texture;
      const resolved = texHandle === 0 ? undefined : render.resolveTexture(texHandle);
      if (texHandle !== 0 && !resolved) continue;
      const mesh = build(cursor, resolved);
      if (!mesh || mesh.indices.length === 0) continue;

      if (customShaderHandle !== 0) {
        const def = render.resolveShader(customShaderHandle);
        if (!def) continue;
        const shaderId = render.compileCustomShader(def, blend);
        if (shaderId === 0) continue;
        const needed = shaderParamSize(def);
        if (needed > paramScratch.length) {
          paramScratch = new Float32Array(Math.max(needed, paramScratch.length * 2));
        }
        const paramCount = readShaderParamsInto(world, entity, Material, def, paramScratch);
        const paramsCopy = paramCount > 0 ? paramScratch.slice(0, paramCount) : undefined;
        const mapHandle = mapField.has(entity) ? mapField.get(entity) : 0;
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (let vi = 0; vi < mesh.positions.length; vi += 2) {
          const px = mesh.positions[vi]!;
          const py = mesh.positions[vi + 1]!;
          if (px < minX) minX = px;
          if (px > maxX) maxX = px;
          if (py < minY) minY = py;
          if (py > maxY) maxY = py;
        }
        const sizeW =
          Number.isFinite(maxX - minX) && maxX > minX ? maxX - minX : (resolved?.width ?? 1);
        const sizeH =
          Number.isFinite(maxY - minY) && maxY > minY ? maxY - minY : (resolved?.height ?? 1);
        custom = {
          shaderId,
          mapHandle,
          sizeW,
          sizeH,
          time: elapsedTime,
          params: paramsCopy,
          paramCount,
        };
      }

      drawn.between(m, entity, prev, global, alpha);
      const mA = m.a;
      const mB = m.b;
      const mC = m.c;
      const mD = m.d;
      const mTx = m.tx;
      const mTy = m.ty;
      const tint = cursor.tint;
      const a = cursor.alpha;
      const layer = cursor.layer;
      const zIndex = cursor.zIndex;
      const layerDef = render.layers.defs[layer];
      const ySort = layerDef?.sort === "y" ? mTy : 0;
      const capturedCustom = custom;

      emit({
        layer,
        zIndex,
        ySort,
        tie: tieOffset + entitySlot(entity),
        emit: (batch) =>
          emitMesh(
            batch,
            mesh,
            mA,
            mB,
            mC,
            mD,
            mTx,
            mTy,
            tint,
            a,
            texHandle,
            blend,
            capturedCustom,
          ),
      });
    }
  };

  return {
    collect(alpha, _realDt, emit) {
      collectKind<typeof Polygon2D>(qPoly, alpha, emit, (c, tex) =>
        buildPolygon(shapes, c, tex ? { width: tex.width, height: tex.height } : undefined),
      );
      collectKind<typeof Line2D>(qLine, alpha, emit, (c, tex) =>
        buildLine(shapes, c, tex ? { width: tex.width, height: tex.height } : undefined),
      );
      collectKind<typeof Primitive2D>(qPrim, alpha, emit, (c) => primitiveMesh(c));
      collectKind<typeof Mesh2D>(qMesh, alpha, emit, (c) => shapes.meshes.get(c.mesh));

      // InstancedMesh2D
      const [instC, instGlobal, instPrev] = qInst.cursors;
      const hasMats = materials.count() > 0;
      for (let i = 0, n = qInst.count(); i < n; i++) {
        const entity: EntityId = qInst.seek(i);
        if (!render.isEntityVisible(entity, visKind)) continue;
        if (!instC.visible || instC.alpha <= 0) continue;
        const set = shapes.instances(instC.instances);
        if (!set || set.count === 0) continue;
        const texHandle = instC.texture;
        const resolved = texHandle === 0 ? undefined : render.resolveTexture(texHandle);
        if (texHandle !== 0 && !resolved) continue;

        let mesh: MeshData | undefined;
        if (instC.mesh !== 0) {
          mesh = shapes.meshes.get(instC.mesh);
        } else if (resolved) {
          mesh = centredRect(resolved.width, resolved.height);
        } else {
          mesh = centredRect(1, 1);
        }
        if (!mesh || mesh.indices.length === 0) continue;

        drawn.between(m, entity, instPrev, instGlobal, alpha);
        const pA = m.a;
        const pB = m.b;
        const pC = m.c;
        const pD = m.d;
        const pTx = m.tx;
        const pTy = m.ty;
        const baseTint = instC.tint;
        const baseAlpha = instC.alpha;
        const layer = instC.layer;
        const zIndex = instC.zIndex;
        const blend = hasMats && blendField.has(entity) ? blendField.get(entity) : BlendMode.Normal;
        const layerDef = render.layers.defs[layer];
        const ySort = layerDef?.sort === "y" ? pTy : 0;
        const capturedMesh = mesh;
        const count = set.count;
        const data = set.data;

        emit({
          layer,
          zIndex,
          ySort,
          tie: tieOffset + 0x040000 + entitySlot(entity),
          emit: (batch) => {
            const br = ((baseTint >>> 16) & 0xff) / 255;
            const bg = ((baseTint >>> 8) & 0xff) / 255;
            const bb = (baseTint & 0xff) / 255;
            for (let k = 0; k < count; k++) {
              const off = k * INSTANCE_STRIDE;
              const ix = data[off]!;
              const iy = data[off + 1]!;
              const rot = data[off + 2]!;
              const sx = data[off + 3]!;
              const sy = data[off + 4]!;
              const ir = data[off + 5]!;
              const ig = data[off + 6]!;
              const ib = data[off + 7]!;
              const ia = data[off + 8]! * baseAlpha;
              if (ia <= 0) continue;

              const cos = Math.cos(rot);
              const sin = Math.sin(rot);
              const la = cos * sx;
              const lb = sin * sx;
              const lc = -sin * sy;
              const ld = cos * sy;

              const ma = pA * la + pC * lb;
              const mb = pB * la + pD * lb;
              const mc = pA * lc + pC * ld;
              const md = pB * lc + pD * ld;
              const mtx = pA * ix + pC * iy + pTx;
              const mty = pB * ix + pD * iy + pTy;

              const packedTint =
                ((Math.round(Math.min(1, Math.max(0, br * ir)) * 255) << 16) |
                  (Math.round(Math.min(1, Math.max(0, bg * ig)) * 255) << 8) |
                  Math.round(Math.min(1, Math.max(0, bb * ib)) * 255)) >>>
                0;
              emitMesh(
                batch,
                capturedMesh,
                ma,
                mb,
                mc,
                md,
                mtx,
                mty,
                packedTint,
                ia,
                texHandle,
                blend,
              );
            }
          },
        });
      }
    },
    dispose() {
      centredRectCache.clear();
    },
  };
}

/** Draws `@takten/shapes` components (`Polygon2D`, `Line2D`, `Primitive2D`, `Mesh2D`, `InstancedMesh2D`) on `@takten/render-native`. */
export function nativeShapes(): Plugin<never, Render | Shapes> {
  return {
    name: "render-native.shapes",
    requires: ["render", "shapes"],
    build(b) {
      b.layer(
        Layer.effectDiscard(
          Effect.gen(function* () {
            const app = yield* CurrentApp;
            const render = (yield* Render) as NativeRender;
            const shapes = yield* Shapes;
            const disposers: (() => void)[] = [];
            const worldContributor = createWorldShapesContributor(render, shapes, app.world, false);
            const removeWorld = render.addContributor(worldContributor);
            disposers.push(() => {
              removeWorld();
              worldContributor.dispose?.();
            });
            if (app.hasPresentation) {
              const presContributor = createWorldShapesContributor(
                render,
                shapes,
                app.presentation,
                true,
              );
              const removePres = render.addContributor(presContributor);
              disposers.push(() => {
                removePres();
                presContributor.dispose?.();
              });
            }
            yield* Effect.addFinalizer(() => Effect.sync(() => disposers.forEach((d) => d())));
          }),
        ),
      );
    },
  };
}
