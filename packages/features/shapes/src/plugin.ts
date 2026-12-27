import {
  createDataAssets,
  DataReader,
  type Assets,
  type AssetsApi,
  type DataAssets,
  type DataFiles,
} from "@takten/assets";
import type { Plugin } from "@takten/core";
import { hashString } from "@takten/math";
import type { MeshData } from "@takten/render";
import { readCurve, readGradient, type ColorStop, type Curve, type Gradient } from "@takten/tween";

import { readMesh, readOutline, type MeshDef, type OutlineDef } from "./assets";
import { InstancedMesh2D, Line2D, Mesh2D, Polygon2D, Primitive2D } from "./components";
import type { Instances } from "./instances";
import { provideShapes, Shapes } from "./layer";
import type { Outline } from "./polygonMesh";

export { Shapes };

export interface ShapeRegistration {
  readonly handle: number;
  /** Releases the data after all entities using it are despawned. */
  release(): void;
}

export interface ShapeGeometry<TDef, T> extends DataAssets<TDef, T> {
  /** Registers app-local geometry for presentation entities. */
  register(definition: TDef): ShapeRegistration;
}

export interface ShapesApi {
  readonly outlines: ShapeGeometry<OutlineDef, Outline>;
  readonly meshes: ShapeGeometry<MeshDef, MeshData>;
  readonly curves: DataAssets<Curve, Curve>;
  readonly gradients: DataAssets<readonly ColorStop[], Gradient>;
  /** Names a set of instances and returns its handle, which depends on the name only. */
  addInstances(name: string, instances: Instances): number;
  instances(handle: number): Instances | undefined;
  /** Removes a set after all entities using it are despawned. */
  removeInstances(handle: number): boolean;
}

function geometry<TDef, T>(
  assets: AssetsApi,
  kind: string,
  read: (reader: DataReader) => T,
  files: DataFiles | undefined,
): ShapeGeometry<TDef, T> {
  const data = createDataAssets<TDef, T>(assets, kind, read, files);
  // File and inline data assets use only the low 31 bits.
  const first = 0x8000_0000;
  let next = first;
  const runtime = new Map<number, T>();
  return {
    ...data,
    get: (handle) => (handle >= first ? runtime.get(handle) : data.get(handle)),
    register(definition) {
      if (next > 0xffff_ffff) throw new Error(`[shapes] ran out of runtime ${kind} handles`);
      const value = read(new DataReader(definition, `runtime ${kind}`));
      const handle = next++;
      runtime.set(handle, value);
      return { handle, release: () => void runtime.delete(handle) };
    },
    release() {
      runtime.clear();
      data.release();
    },
  };
}

export interface ShapesPluginOptions {
  /** Loads "shape", "mesh", "curve" and "gradient" files. Without it only inline definitions work. */
  readonly platform?: DataFiles;
}

function createShapes(assets: AssetsApi, files: DataFiles | undefined) {
  const sets = new Map<number, { readonly name: string; readonly instances: Instances }>();
  const kinds = {
    outlines: geometry<OutlineDef, Outline>(assets, "shape", readOutline, files),
    meshes: geometry<MeshDef, MeshData>(assets, "mesh", readMesh, files),
    curves: createDataAssets<Curve, Curve>(assets, "curve", readCurve, files),
    gradients: createDataAssets<readonly ColorStop[], Gradient>(
      assets,
      "gradient",
      readGradient,
      files,
    ),
  };
  return {
    release() {
      sets.clear();
      for (const kind of Object.values(kinds)) kind.release();
    },
    api: {
      ...kinds,
      addInstances(name: string, instances: Instances) {
        const handle = hashString(name) || 1;
        const taken = sets.get(handle);
        if (taken) {
          throw new Error(`[shapes] instances "${name}" clash with "${taken.name}", already added`);
        }
        sets.set(handle, { name, instances });
        return handle;
      },
      instances: (handle: number) => sets.get(handle)?.instances,
      removeInstances: (handle: number) => sets.delete(handle),
    } satisfies ShapesApi,
  };
}

/** Components and geometry. Add the renderer's plugin as well (`pixiShapes()`) to see them. */
export function shapesPlugin(options: ShapesPluginOptions = {}): Plugin<never, Assets, Shapes> {
  return {
    name: "shapes",
    requires: ["transform", "assets"],
    build(b) {
      b.component(Polygon2D, Line2D, Primitive2D, Mesh2D, InstancedMesh2D);
      provideShapes(b, (assets) => createShapes(assets, options.platform));
    },
  };
}
