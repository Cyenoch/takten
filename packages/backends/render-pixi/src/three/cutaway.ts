import type { ComponentSnapshot } from "@takten/ecs";
import { CutawayFoci, type Cutaway3D } from "@takten/graphics3d";
import { resolveVisualPoint3D, type CutawayFocus, type View3D, type ViewRef } from "@takten/render";
import { Box3, Matrix4, Vector3, Vector4, type Camera, type Material, type Object3D } from "three";
import { minSpatialNdc, spatialDepthGLSL } from "./depth";

export type Mark = ComponentSnapshot<typeof Cutaway3D.schema>;
export interface CoverageSample {
  readonly projection: Matrix4;
  readonly circle: Vector4;
  readonly raster: Vector4;
  readonly edge: Vector4;
}

interface FocusSample {
  groups: number;
  circle: Vector4 | undefined;
  amount: number;
}

export class Cutaways extends CutawayFoci {
  private project(request: CutawayFocus, projection: Matrix4, alpha: number, minNdc: number) {
    const { at, radiusPixels } = request;
    const point = resolveVisualPoint3D(
      at,
      {
        game: this.app.world,
        presentation: this.app.hasPresentation ? this.app.presentation : undefined,
      },
      alpha,
    );
    const p = point && new Vector4(point.x, point.y, point.z, 1).applyMatrix4(projection);
    if (
      !p ||
      !Number.isFinite(p.x + p.y + p.z + p.w) ||
      !(p.w > 0 && p.z >= minNdc * p.w && p.z <= p.w)
    )
      return;
    return p.set(p.x / p.w, p.y / p.w, p.z / p.w, radiusPixels);
  }

  sample(
    view: View3D,
    destination: number | undefined,
    projection: Matrix4,
    alpha: number,
    width: number,
    height: number,
    camera: Camera,
  ) {
    const ref: ViewRef = {
      world: view.cameraWorld && view.cameraWorld !== this.app.world ? "presentation" : "game",
      entity: view.camera,
      seat: view.seat ?? 0,
      destination,
    };
    const entry = this.active(ref);
    if (!entry) return;
    const { id, foci } = entry;
    const { reversedDepth } = camera;
    const minNdc = minSpatialNdc(camera);
    const { width: w, height: h } = view.viewport;
    const raster = new Vector4(w / 2, h / 2, width / 2, height / 2);
    const samples: FocusSample[] = [];
    for (const focus of foci) {
      const circle = this.project(focus, projection, alpha, minNdc);
      if (!circle) focus.amount = 0;
      else if (!focus.fadeSeconds) focus.amount = 1;
      samples.push({ groups: focus.groups, circle, amount: focus.amount });
    }
    if (samples.length === 1 && !samples[0]!.circle) return;
    const matrix = projection.clone();
    // Check membership before batching can hide an unprojected surface in an unmarked group.
    const match = (group: number) => {
      let selected: FocusSample | undefined;
      for (const focus of samples) {
        if (!(focus.groups & group)) continue;
        if (selected)
          throw new Error(
            "[render-pixi] view " +
              id +
              " group " +
              group +
              " matches multiple cutaway masks " +
              selected.groups +
              " and " +
              focus.groups,
          );
        selected = focus;
      }
      return selected;
    };
    const coverage = (root: Object3D, mark: Mark): CoverageSample | undefined => {
      const selected = match(mark.group);
      if (!selected?.circle) return;
      const { circle, amount } = selected;
      if (mark.mode === "stencil" && mark.fallback !== "dither")
        throw new Error(
          "[render-pixi] view " +
            id +
            " group " +
            mark.group +
            " requires a stencil attachment or explicit dither fallback",
        );
      if (!amount) return;
      const bounds = new Box3().setFromObject(root);
      if (!bounds.isEmpty()) {
        // Reject only when every corner is in front of the near plane.
        const projected = bounds.clone().applyMatrix4(matrix);
        const closest = projected.clampPoint(
          new Vector3(circle.x, circle.y, circle.z),
          new Vector3(),
        );
        const dx = (closest.x - circle.x) * raster.x,
          dy = (closest.y - circle.y) * raster.y;
        const behind = reversedDepth ? projected.max.z <= circle.z : projected.min.z >= circle.z;
        if (
          projected.min.z >= minNdc &&
          projected.max.z <= 1 &&
          (behind || dx * dx + dy * dy > circle.w * circle.w)
        )
          return;
      }
      return {
        projection: matrix,
        circle,
        raster,
        edge: new Vector4(
          mark.feather,
          (1 - mark.minCoverage) * amount,
          Number(mark.mode === "clip"),
          Number(mark.shadow === "match"),
        ),
      };
    };
    return { affects: (group: number) => !!match(group)?.circle, coverage };
  }
}

export const cutSample = new WeakMap<Material, CoverageSample>();

/** Project in the original camera even during the shadow or off-axis one-pixel pass. */
export function installCut(material: Material, sample: CoverageSample) {
  cutSample.set(material, sample);
  const compile = material.onBeforeCompile;
  const program = material.customProgramCacheKey();
  material.customProgramCacheKey = () => program + "/cut";
  material.onBeforeCompile = function (shader, renderer) {
    compile.call(this, shader, renderer);
    const cut = cutSample.get(this)!;
    Object.assign(shader.uniforms, {
      tkProjection: { value: cut.projection },
      tkCircle: { value: cut.circle },
      tkRaster: { value: cut.raster },
      tkEdge: { value: cut.edge },
    });
    shader.vertexShader =
      "uniform mat4 tkProjection; varying vec4 tkClip;\n" +
      shader.vertexShader.replace(
        /\}\s*$/u,
        `
    vec4 tkVertex=vec4(transformed,1.0);
    #ifdef USE_INSTANCING
      tkVertex=instanceMatrix*tkVertex;
    #endif
    tkClip=tkProjection*modelMatrix*tkVertex;
}`,
      );
    shader.fragmentShader =
      `precision highp float;
${spatialDepthGLSL}
varying vec4 tkClip;
uniform vec4 tkCircle,tkRaster,tkEdge;
` +
      shader.fragmentShader.replace(
        "void main() {",
        `void main() {
    vec3 ndc=tkClip.xyz/tkClip.w;
    float radius=length((ndc.xy-tkCircle.xy)*tkRaster.xy)/tkCircle.w;
    if(tkClip.w>0.0 && tkDepthInFront(ndc.z,tkCircle.z) && radius<1.0) {
      vec2 pixel=floor((ndc.xy+1.0)*tkRaster.zw);
      float threshold=tkEdge.z>0.5?0.5:fract(52.982*(fract(dot(pixel,vec2(0.06711,0.00584)))));
      float removed=tkEdge.y*(tkEdge.x>0.0?1.0-smoothstep(1.0-tkEdge.x,1.0,radius):1.0);
      if(removed>threshold) discard;
    }`,
      );
  };
}
