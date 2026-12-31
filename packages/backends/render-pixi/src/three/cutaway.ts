import type { ComponentSnapshot } from "@takten/ecs";
import { CutawayFoci, type Cutaway3D } from "@takten/graphics3d";
import { resolveVisualPoint3D, type CutawayFocus, type View3D, type ViewRef } from "@takten/render";
import {
  AlwaysStencilFunc,
  Box3,
  Matrix4,
  Vector3,
  Vector4,
  NoBlending,
  NotEqualStencilFunc,
  ReplaceStencilOp,
  type Camera,
  type Material,
  type Object3D,
} from "three";
import { minSpatialNdc, spatialDepthGLSL, stencilBits } from "./depth";

export type Mark = ComponentSnapshot<typeof Cutaway3D.schema>;
export interface CoverageSample {
  /** A straddling mesh can also have fragments behind the focus inside the aperture. */
  readonly stencil?: "front" | "straddling";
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
      if (!amount) return;
      let front = false;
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
        front =
          projected.min.z >= minNdc &&
          projected.max.z <= 1 &&
          (reversedDepth ? projected.min.z > circle.z : projected.max.z < circle.z);
        if (
          projected.min.z >= minNdc &&
          projected.max.z <= 1 &&
          (behind || dx * dx + dy * dy > circle.w * circle.w)
        )
          return;
      }
      return {
        stencil: mark.mode === "stencil" ? (front ? "front" : "straddling") : undefined,
        projection: matrix,
        circle,
        raster,
        edge: new Vector4(
          mark.feather,
          (1 - mark.minCoverage) * amount,
          Number(mark.mode !== "dither"),
          Number(mark.shadow === "match"),
        ),
      };
    };
    return { affects: (group: number) => !!match(group)?.circle, coverage };
  }
}

export const cutSample = new WeakMap<Material, CoverageSample>();

export const apertureWriter = {
  colorWrite: false,
  depthTest: false,
  depthWrite: false,
  blending: NoBlending,
  stencilWrite: true,
  stencilWriteMask: stencilBits.cutaway,
  stencilFunc: AlwaysStencilFunc,
  stencilZPass: ReplaceStencilOp,
} as const;

/** Each reference lasts until another aperture writes over it. Clear the low
 * nibble on wrap so any number of independently overlapping foci can be drawn. */
export class Apertures {
  private previous?: CoverageSample;
  private reference = 0;

  reset() {
    this.previous = undefined;
    this.reference = 0;
  }

  apply(receiver: Material, cut: CoverageSample, write: (ref: number) => void) {
    if (this.previous !== cut) {
      if (this.reference === stencilBits.cutaway) {
        this.reference = 0;
        write(0);
      }
      write(++this.reference);
      this.previous = cut;
    }
    receiver.stencilRef = this.reference;
  }
}

export function stencilReceiver(material: Material) {
  material.stencilWrite = true;
  material.stencilFunc = NotEqualStencilFunc;
  material.stencilFuncMask = stencilBits.cutaway;
  material.stencilWriteMask = 0;
}

/** Project in the original camera even during the shadow or off-axis one-pixel pass. */
export function installCut(material: Material, sample: CoverageSample, receiver = false) {
  cutSample.set(material, sample);
  const compile = material.onBeforeCompile;
  const program = material.customProgramCacheKey();
  const front = receiver && sample.stencil === "front";
  material.customProgramCacheKey = () => program + "/cut/" + front;
  material.onBeforeCompile = function (shader, renderer) {
    compile.call(this, shader, renderer);
    if (front && !shader.defines?.TK_SURFACE_PASS && !shader.defines?.TK_DIFFUSE_PASS) return;
    Object.assign(shader.uniforms, {
      tkProjection: { value: sample.projection },
      tkCircle: { value: sample.circle },
      tkRaster: { value: sample.raster },
      tkEdge: { value: sample.edge },
    });
    shader.vertexShader =
      "uniform mat4 tkProjection; varying vec4 tkClip;\n" +
      shader.vertexShader.replace(
        /\}\s*$/u,
        `
    vec4 tkVertex=vec4(transformed,1.0);
    #ifdef USE_BATCHING
      tkVertex=batchingMatrix*tkVertex;
    #endif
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
