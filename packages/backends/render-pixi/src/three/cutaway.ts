import type { App } from "@takten/core";
import type { ComponentSnapshot } from "@takten/ecs";
import { sampleDrawable3D, sampleSocket3D, type Cutaway3D } from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import {
  isVisualPointRef,
  trackRenderTimeline,
  type CutawayFocus,
  type View3D,
  type ViewRef,
} from "@takten/render";
import { Transform3D } from "@takten/transform";
import { Box3, Matrix4, Vector3, Vector4, type Material, type Object3D } from "three";

export type Mark = ComponentSnapshot<typeof Cutaway3D.schema>;
export interface CoverageSample {
  readonly projection: Matrix4;
  readonly circle: Vector4;
  readonly raster: Vector4;
  readonly edge: Vector4;
}

interface Focus {
  view: ViewRef;
  request: CutawayFocus;
  amount: number;
  current: () => boolean;
}
function key(ref: ViewRef) {
  return [ref.world, ref.entity, ref.seat, ref.destination ?? "canvas"].join("/");
}

export class Cutaways {
  private readonly entries = new Map<string, Focus>();
  constructor(private readonly app: App) {}

  set(view: ViewRef, request: CutawayFocus | undefined) {
    const id = key(view);
    if (!request) {
      this.entries.delete(id);
      return;
    }
    if (
      !Number.isFinite(request.radiusPixels) ||
      request.radiusPixels <= 0 ||
      !Number.isFinite(request.fadeSeconds) ||
      request.fadeSeconds < 0
    )
      throw new Error(
        "[render] cutaway " + id + " requires positive radiusPixels and nonnegative fadeSeconds",
      );
    const prior = this.entries.get(id);
    const amount = prior?.current() && prior.request.groups === request.groups ? prior.amount : 0;
    this.entries.set(id, {
      view,
      request,
      amount: request.fadeSeconds ? amount : 1,
      current: trackRenderTimeline(this.app),
    });
  }

  resetFade() {
    for (const focus of this.entries.values()) focus.amount = focus.request.fadeSeconds ? 0 : 1;
  }

  advance(seconds: number) {
    for (const [id, focus] of this.entries) {
      const world = focus.view.world === "game" ? this.app.world : this.app.presentation;
      if (!focus.current() || !world.isAlive(focus.view.entity)) {
        this.entries.delete(id);
        continue;
      }
      if (focus.request.fadeSeconds)
        focus.amount = Math.min(1, focus.amount + seconds / focus.request.fadeSeconds);
    }
  }

  sample(
    view: View3D,
    destination: number | undefined,
    projection: Matrix4,
    alpha: number,
    width: number,
    height: number,
    nearNdc: number,
  ) {
    if (!this.entries.size) return;
    const id = key({
      world: view.cameraWorld && view.cameraWorld !== this.app.world ? "presentation" : "game",
      entity: view.camera,
      seat: view.seat ?? 0,
      destination,
    });
    const focus = this.entries.get(id);
    if (!focus || !focus.current()) return;
    const { at, radiusPixels, groups } = focus.request;
    let point;
    if (!isVisualPointRef(at)) point = at;
    else {
      const world = at.world === "game" ? this.app.world : this.app.presentation;
      const { entity } = at;
      if (world.isActive(entity) && world.has(entity, Transform3D)) {
        const pose =
          at.socket === undefined
            ? sampleDrawable3D(world, entity, alpha)
            : sampleSocket3D(world, entity, at.socket, alpha);
        if (pose)
          point = affine3D.transformPoint(
            { x: 0, y: 0, z: 0 },
            pose,
            at.offset ?? { x: 0, y: 0, z: 0 },
          );
      }
    }
    const p = point && new Vector4(point.x, point.y, point.z, 1).applyMatrix4(projection);
    if (
      !p ||
      !Number.isFinite(p.x + p.y + p.z + p.w) ||
      !(p.w > 0 && p.z >= nearNdc * p.w && p.z <= p.w)
    ) {
      focus.amount = 0;
      return;
    }
    if (!focus.request.fadeSeconds) focus.amount = 1;
    const { width: w, height: h } = view.viewport;
    const circle = new Vector4(p.x / p.w, p.y / p.w, p.z / p.w, radiusPixels);
    const raster = new Vector4(w / 2, h / 2, width / 2, height / 2);
    const amount = focus.amount;
    const matrix = projection.clone();
    return (root: Object3D, mark: Mark): CoverageSample | undefined => {
      if (!(mark.group & groups)) return;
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
        if (
          projected.min.z >= nearNdc &&
          projected.max.z <= 1 &&
          (projected.min.z >= circle.z || dx * dx + dy * dy > radiusPixels * radiusPixels)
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
varying vec4 tkClip;
uniform vec4 tkCircle,tkRaster,tkEdge;
` +
      shader.fragmentShader.replace(
        "void main() {",
        `void main() {
    vec3 ndc=tkClip.xyz/tkClip.w;
    float radius=length((ndc.xy-tkCircle.xy)*tkRaster.xy)/tkCircle.w;
    if(tkClip.w>0.0 && ndc.z<tkCircle.z && radius<1.0) {
      vec2 pixel=floor((ndc.xy+1.0)*tkRaster.zw);
      float threshold=tkEdge.z>0.5?0.5:fract(52.982*(fract(dot(pixel,vec2(0.06711,0.00584)))));
      float removed=tkEdge.y*(tkEdge.x>0.0?1.0-smoothstep(1.0-tkEdge.x,1.0,radius):1.0);
      if(removed>threshold) discard;
    }`,
      );
  };
}
