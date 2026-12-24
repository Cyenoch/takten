import { showsLayer, type View3D } from "@takten/render";
import {
  Box3,
  Material,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshDepthMaterial,
  MeshStandardMaterial,
  ShaderMaterial,
  Vector3,
  type Texture,
} from "three";
import { installCut, cutSample, type CoverageSample, type Cutaways } from "./cutaway";
import { installDecals, type Decals, type DecalRun } from "./decals";
import type { Drawable } from "./instances";
import type { SpatialDevice } from "./device";
import { destinationMode, destinationInputs } from "./blend";

export interface ViewInputs {
  mode?: number;
  instances?: boolean;
  cut?: CoverageSample;
  decals?: {
    table: NonNullable<Decals["texture"]>;
    runs: DecalRun[];
    inverse: Matrix4;
    size: Vector3;
  };
}

interface Variant {
  release(): void;
  material: Material;
  inputs: ViewInputs;
  depth?: MeshDepthMaterial;
  used: boolean;
}

/** Restore the original bindings before another seat or a new frame selects its geometry. */
export class ViewMaterials {
  private readonly originals = new Map<Mesh, Material | Material[]>();
  private readonly variants = new Map<string, Variant>();
  private readonly programVariants = new Map<Material, Material>();

  programMaterial(source: Material) {
    return this.programVariants.get(source) ?? source;
  }

  restore() {
    for (const [mesh, original] of this.originals) {
      mesh.material = original;
      mesh.customDepthMaterial = undefined;
    }
    this.originals.clear();
    this.programVariants.clear();
  }
  begin() {
    this.restore();
    for (const item of this.variants.values()) {
      if (!item.used) {
        item.release();
      } else item.used = false;
    }
  }
  dispose() {
    this.restore();
    for (const variant of this.variants.values()) {
      variant.release();
    }
    this.variants.clear();
  }

  apply(
    draws: readonly Drawable[],
    view: View3D,
    focus: ReturnType<Cutaways["sample"]>,
    decals: Decals,
    projection: Matrix4,
    width: number,
    height: number,
    sample: (handle: number, data: boolean) => Texture | undefined,
    gpu?: SpatialDevice["viewMaterial"],
  ) {
    const inverse = projection.clone().invert();
    const images = new Map<number, Texture | undefined>();
    const image = (handle: number, data: boolean) => {
      const key = data ? -handle : handle;
      if (!images.has(key)) images.set(key, sample(handle, data));
      return images.get(key);
    };
    const size = new Vector3(width, height, 0);
    for (const { root, mark, layer, surface } of draws) {
      if (!root.visible) continue;
      const cut = mark && focus?.(root, mark);
      const instances = root instanceof Mesh && root.geometry.hasAttribute("tkCoverage");
      const runs: DecalRun[] = [];
      const single =
        root instanceof Mesh && !Array.isArray(root.material) ? root.material : undefined;
      if (decals.rows.length && layer < 32 && !single?.transparent) {
        const bounds = new Box3().setFromObject(root);
        for (const [i, { entity, data }] of decals.rows.entries()) {
          if (
            !showsLayer(view, data.layer) ||
            !(data.receiverMask & (1 << layer)) ||
            !bounds.intersectsBox(decals.bounds[i]!)
          )
            continue;
          const color = image(data.texture, false);
          if (!color) continue;
          const normal = data.normalMap ? image(data.normalMap, true) : undefined;
          if (data.normalMap && !normal && data.fallback !== "color")
            throw new Error("Decal3D entity " + entity + " requires normalMap");
          const last = runs.at(-1);
          if (
            last &&
            last.color === color &&
            last.normal === normal &&
            last.start + last.count === i
          )
            last.count++;
          else runs.push({ start: i, count: 1, color, normal });
        }
      }
      if (!cut && !instances && !runs.length && !(gpu && (!single || destinationMode.has(single))))
        continue;
      root.traverseVisible((mesh) => {
        if (!(mesh instanceof Mesh)) return;
        const variant = (source: Material) => {
          const lit =
            source instanceof MeshStandardMaterial || "isMeshStandardNodeMaterial" in source;
          const projected =
            !source.transparent && runs.length > 0 && (lit || source instanceof MeshBasicMaterial);
          const mode = destinationMode.get(source);
          if (!cut && !instances && !projected && !(gpu && mode !== undefined)) return source;
          const selected = projected
            ? runs.map((run) => {
                if (!run.normal || (lit && !gpu)) return run;
                const required = decals.rows
                  .slice(run.start, run.start + run.count)
                  .find((row) => row.data.fallback !== "color");
                if (required)
                  throw new Error(
                    "Decal3D entity " + required.entity + " requires receiver normal support",
                  );
                return { ...run, normal: undefined };
              })
            : [];
          if (selected.reduce((n, run) => n + 1 + Number(!!run.normal), 0) > 12)
            throw new Error(
              "Decal3D entity " +
                decals.rows[selected[0]!.start]!.entity +
                " exceeds receiver sampler budget (12)",
            );
          const table = decals.texture;
          const key = [
            source.id,
            source.version,
            instances,
            cut && JSON.stringify(mark),
            projected && table?.id,
            ...selected.map((run) =>
              [run.start, run.count, run.color.id, run.normal?.id].join(":"),
            ),
          ].join("/");
          let item = this.variants.get(key);
          if (!item) {
            const inputs: ViewInputs = {
              mode,
              instances,
              cut: cut && {
                projection: cut.projection.clone(),
                circle: cut.circle.clone(),
                raster: cut.raster.clone(),
                edge: cut.edge.clone(),
              },
              decals: projected
                ? { table: table!, runs: selected, inverse: inverse.clone(), size: size.clone() }
                : undefined,
            };
            const material = gpu ? gpu(source, inputs) : source.clone();
            const bind = destinationInputs.get(source);
            if (bind && !gpu) destinationInputs.set(material, bind);
            if (mode !== undefined) destinationMode.set(material, mode);
            if (!gpu) {
              material.onBeforeCompile = source.onBeforeCompile;
              material.customProgramCacheKey = source.customProgramCacheKey.bind(source);
              if (source instanceof ShaderMaterial && material instanceof ShaderMaterial)
                material.uniforms = source.uniforms;
              if (instances) installCoverage(material);
              if (inputs.cut) installCut(material, inputs.cut);
              const projection = inputs.decals;
              if (projection)
                installDecals(
                  material,
                  projection.table,
                  selected,
                  projection.inverse,
                  projection.size,
                  lit,
                );
            }
            const release = () => {
              source.removeEventListener("dispose", release);
              material.dispose();
              item?.depth?.dispose();
              this.variants.delete(key);
            };
            source.addEventListener("dispose", release);
            item = { material, inputs, used: true, release };
            if (!gpu && (instances || (inputs.cut && mark?.shadow === "match"))) {
              item.depth = new MeshDepthMaterial();
              if (instances) installCoverage(item.depth);
              if (inputs.cut && mark?.shadow === "match") installCut(item.depth, inputs.cut);
            }
            this.variants.set(key, item);
          }
          item.used = true;
          const current = item.inputs.cut;
          if (cut && current) {
            current.circle.copy(cut.circle);
            current.raster.copy(cut.raster);
            current.projection.copy(cut.projection);
            current.edge.copy(cut.edge);
            cutSample.set(item.material, current);
          }
          if (item.depth) {
            item.depth.opacity = source.opacity;
            mesh.customDepthMaterial = item.depth;
          }
          item.inputs.decals?.inverse.copy(inverse);
          item.inputs.decals?.size.copy(size);
          if (!gpu && !(source instanceof ShaderMaterial)) item.material.copy(source);
          item.material.visible = source.visible;
          if (gpu) {
            item.material.opacity = source.opacity;
            item.material.alphaTest = source.alphaTest;
            if ("color" in source && "color" in item.material) item.material.color = source.color;
          }
          if (surface && "program" in surface && source === surface.material)
            this.programVariants.set(source, item.material);
          if (instances) item.material.userData.instanceCoverage = true;
          return item.material;
        };
        this.originals.set(mesh, mesh.material);
        mesh.material = Array.isArray(mesh.material)
          ? mesh.material.map(variant)
          : variant(mesh.material);
      });
    }
  }
}

function installCoverage(material: Material) {
  const compile = material.onBeforeCompile;
  const key = material.customProgramCacheKey();
  material.customProgramCacheKey = () => key + "/instanceCoverage";
  material.onBeforeCompile = function (shader, renderer) {
    compile.call(this, shader, renderer);
    shader.vertexShader =
      "attribute vec2 tkCoverage; varying vec2 tkAlpha;\n" +
      shader.vertexShader.replace(
        "#include <project_vertex>",
        "#include <project_vertex>\n tkAlpha=tkCoverage;",
      );
    shader.fragmentShader =
      "precision highp float;\nvarying vec2 tkAlpha;\n" +
      shader.fragmentShader.replace(
        "#include <alphatest_fragment>",
        "diffuseColor.a*=tkAlpha.x; if(diffuseColor.a<tkAlpha.y)discard;",
      );
  };
}
