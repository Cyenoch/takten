import {
  BufferGeometry,
  EqualStencilFunc,
  Mesh,
  NotEqualStencilFunc,
  ShaderMaterial,
  type GeometryGroup,
  type Material,
} from "three";
import { Apertures, apertureWriter, type CoverageSample } from "./cutaway";

// No attributes or index buffer. r188's public renderBufferDirect can submit
// this triangle inside a material callback without starting another render pass.
export class ApertureGL extends Apertures {
  private readonly geometry = new BufferGeometry();
  private readonly shader = new ShaderMaterial({
    ...apertureWriter,
    uniforms: {
      circle: { value: null },
      raster: { value: null },
      edge: { value: null },
      clearMask: { value: false },
    },
    vertexShader: `
      uniform highp vec4 circle, raster;
      uniform bool clearMask;
      void main() {
        vec2 triangle = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
        vec2 ndc = clearMask ? triangle : circle.xy + triangle * (circle.w + 1.0) / raster.xy;
        gl_Position = vec4(ndc, 0.0, 1.0);
      }`,
    fragmentShader: `precision highp float;
      uniform highp vec4 circle, raster, edge;
      uniform bool clearMask;
      void main() {
        vec2 ndc = gl_FragCoord.xy / raster.zw - 1.0;
        float radius = length((ndc - circle.xy) * raster.xy) / circle.w;
        float weight = edge.x > 0.0 ? 1.0 - smoothstep(1.0 - edge.x, 1.0, radius) : 1.0;
        if (!clearMask && (radius >= 1.0 || weight * edge.y <= 0.5)) discard;
        gl_FragColor = vec4(0.0);
      }`,
  });
  private readonly proxy = new Mesh(this.geometry, this.shader);

  install(receiver: Material, cut: CoverageSample) {
    const { proxy, shader } = this;
    const before = receiver.onBeforeRender;
    const apply = this.apply.bind(this);
    receiver.onBeforeRender = function (renderer, scene, camera, geometry, object, group) {
      before.call(this, renderer, scene, camera, geometry, object, group);
      // Geometry and shadow variants inherit this callback but carry their own clipping.
      if (this !== receiver || !renderer.getRenderTarget()?.stencilBuffer) return;
      apply(receiver, cut, (ref) => {
        const { uniforms } = shader;
        uniforms.circle!.value = cut.circle;
        uniforms.raster!.value = cut.raster;
        uniforms.edge!.value = cut.edge;
        uniforms.clearMask!.value = ref === 0;
        shader.uniformsNeedUpdate = true;
        shader.stencilRef = ref;
        renderer.renderBufferDirect(camera, scene, proxy.geometry, shader, proxy, {
          start: 0,
          count: 3,
        });
      });
      if (cut.stencil !== "straddling") return;
      // Inside the aperture only fragments behind the focus survive. The two
      // stencil tests are disjoint, including on transparent surfaces.
      receiver.stencilFunc = EqualStencilFunc;
      try {
        // r188 passes GeometryGroup | null despite Material.d.ts declaring Group.
        renderer.renderBufferDirect(
          camera,
          scene,
          geometry,
          receiver,
          object,
          group as unknown as GeometryGroup,
        );
      } finally {
        receiver.stencilFunc = NotEqualStencilFunc;
      }
    };
  }

  dispose() {
    this.geometry.dispose();
    this.shader.dispose();
  }
}
