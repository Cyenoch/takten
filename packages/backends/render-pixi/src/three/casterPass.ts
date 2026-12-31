import type { SurfaceProgram } from "@takten/render";
import {
  BackSide,
  type Box3,
  DoubleSide,
  FrontSide,
  Matrix3,
  Matrix4,
  MeshDepthMaterial,
  MeshStandardMaterial,
  OrthographicCamera,
  Scene,
  ShaderLib,
  ShaderMaterial,
  Vector2,
  WebGLRenderer,
  WebGLRenderTarget,
  type Camera,
  type Material,
  type Mesh,
  type Object3D,
  type RenderTarget,
} from "three";
import type { Renderer, ShadowBaseNode } from "three/webgpu";
import { shadowExtent, type ShadowTile, type ShadowLight } from "./shadowAtlas";
import type { ShadowDepth } from "./shadowDepth";
import type { Caster } from "./casterInputs";
import { crowds } from "./crowd";
import { cutSample, installCut } from "./cutaway";
import { landscapeSamples } from "./landscape";
import { installLandscapeGL } from "./landscapeGL";
import { usesShadowProgram } from "./programs";

const shadowSides = [BackSide, FrontSide, DoubleSide] as const;
const depthLayer = 2;

export interface ShadowBlit {
  draw(renderer: Renderer, source?: RenderTarget, offsetX?: number, offsetY?: number): void;
  dispose(): void;
}

// Keep the authored surface hook before lighting, decals and camera effects are added.
interface ShadowProgram {
  readonly compile: Material["onBeforeCompile"];
  readonly spatial: SurfaceProgram["spatial"];
}
export const shadowPrograms = new WeakMap<Material, ShadowProgram>();

function maskedProgram(source: Material, program: ShadowProgram, view: ShadowPass) {
  const lit = !(source instanceof ShaderMaterial);
  const shader = lit ? ShaderLib.standard : source;
  const material = new ShaderMaterial({
    vertexShader: shader.vertexShader,
    fragmentShader: shader.fragmentShader,
    vertexColors: source.vertexColors,
    colorWrite: false,
    uniforms: lit
      ? {
          opacity: {
            get value() {
              return source.opacity;
            },
          },
          alphaTest: {
            get value() {
              return source.alphaTest;
            },
          },
        }
      : { ...source.uniforms },
  });
  const key = source.customProgramCacheKey() + "/shadow";
  material.customProgramCacheKey = () => key;
  if (program.spatial.viewDependent !== false) {
    // Compute model-to-eye directly, as in the color pass. Composing two
    // rounded GPU transforms can cross the alpha cutoff at the horizon.
    const modelView = new Matrix4();
    const normal = new Matrix3();
    material.uniforms.tkDisplayModelView = { value: modelView };
    material.uniforms.tkDisplayNormal = { value: normal };
    material.onBeforeRender = (_renderer, _scene, _camera, _geometry, object) => {
      modelView.multiplyMatrices(view.displayView, object.matrixWorld);
      normal.getNormalMatrix(modelView);
      // Several parts of one model can share a slot and a program.
      material.uniformsNeedUpdate = true;
    };
  }
  material.onBeforeCompile = function (stage, renderer) {
    program.compile.call(this, stage, renderer);
    if (lit) {
      const end = stage.fragmentShader.indexOf("#include <lights_physical_fragment>");
      stage.fragmentShader =
        "precision highp float;\n" +
        stage.fragmentShader.slice(0, end) +
        "gl_FragColor=vec4(0.0);\n}";
    }
    if (program.spatial.viewDependent === false) return;
    Object.assign(stage.uniforms, {
      // The color pass may be warming a 4×4 target. The cached mask belongs to the full view.
      uSize: { value: view.size },
      tkDisplayProjection: { value: view.projection },
      tkDisplayOrtho: view.ortho,
    });
    // Project only gl_Position through the light. All authored inputs see the receiver camera.
    const shadowSide = source.shadowSide ?? shadowSides[source.side];
    const sign = lit && (source.side === BackSide) !== (shadowSide === BackSide) ? "-" : "";
    stage.vertexShader =
      "uniform mat4 tkDisplayModelView; uniform mat3 tkDisplayNormal;\n#define normalMatrix tkDisplayNormal\n" +
      stage.vertexShader.replace(
        /\}\s*$/u,
        `vec4 tkObject = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
          tkObject = instanceMatrix * tkObject;
        #endif
        tkNormal = ${sign}tkNormal;
        tkView = (tkDisplayModelView * tkObject).xyz;
      }`,
      );
    stage.fragmentShader =
      "precision highp float;\nuniform mat4 tkDisplayProjection; uniform bool tkDisplayOrtho;\n" +
      stage.fragmentShader
        .replace(
          "vec2 coord = gl_FragCoord.xy / uSize;",
          "vec4 tkScreen=tkDisplayProjection*vec4(tkView,1.0); vec2 coord=tkScreen.xy/(abs(tkScreen.w)<1e-7?1.0:tkScreen.w)*0.5+0.5;",
        )
        .replace("viewDirection = isOrthographic ?", "viewDirection = tkDisplayOrtho ?")
        .replace(
          "uniform mat3 normalMatrix;",
          "uniform mat3 tkDisplayNormal;\n#define normalMatrix tkDisplayNormal\n",
        );
  };
  const landscape = landscapeSamples.get(source);
  if (landscape) installLandscapeGL(material, landscape, true);
  const cut = cutSample.get(source);
  if (cut?.edge.w) installCut(material, cut);
  return material;
}

/** A borrowed set of roots retains the original skinned hierarchy, draw ranges and instance buffers. */
export class ShadowPass {
  readonly size = new Vector2();
  readonly displayView = new Matrix4();
  readonly projection = new Matrix4();
  readonly ortho = { value: false };
  private readonly scene = new Scene();
  private readonly roots = new Set<Object3D>();
  private readonly originals = new Map<Mesh, Material | Material[]>();
  private readonly materials = new Map<Material, Material>();
  renderer!: WebGLRenderer | Renderer;
  private previousTarget: RenderTarget | null = null;
  private previousLayer = 0;
  private previousMip = 0;
  private autoClear = true;
  private measured = false;
  private blit?: ShadowBlit;
  private renderObject?: ReturnType<Renderer["getRenderObjectFunction"]>;
  draws = 0;
  triangles = 0;

  constructor() {
    this.scene.matrixWorldAutoUpdate = false;
  }

  begin(renderer: WebGLRenderer | Renderer, measured: boolean, view: Camera, blit?: ShadowBlit) {
    this.renderer = renderer;
    this.blit = blit;
    this.previousTarget = renderer.getRenderTarget();
    this.previousLayer = renderer.getActiveCubeFace();
    this.previousMip = renderer.getActiveMipmapLevel();
    this.autoClear = renderer.autoClear;
    this.measured = measured;
    this.displayView.copy(view.matrixWorldInverse);
    this.projection.copy(view.projectionMatrix);
    this.ortho.value = view instanceof OrthographicCamera;
    renderer.autoClear = false;
    if (blit && !(renderer instanceof WebGLRenderer))
      this.renderObject = renderer.getRenderObjectFunction();
  }

  use(light: ShadowLight) {
    this.draws = this.triangles = 0;
    const { renderer } = this;
    if (this.blit && !(renderer instanceof WebGLRenderer)) {
      // Preserve r188's per-material alpha, displacement and shadow mask handling.
      const node = light.shadow.shadowNode as ShadowBaseNode;
      this.scene.overrideMaterial = node.getShadowMaterial();
      // r188 forwards a geometry group even though ShadowBaseNode.d.ts calls it a Group.
      renderer.setRenderObjectFunction(
        node.getShadowRenderObjectFunction(renderer) as unknown as ReturnType<
          Renderer["getRenderObjectFunction"]
        >,
      );
    }
  }

  private readonly release = ({ target }: { target: Material }) => {
    target.removeEventListener("dispose", this.release);
    this.materials.get(target)?.dispose();
    this.materials.delete(target);
  };

  private readonly depth = (source: Material, custom?: Material) => {
    const registered = shadowPrograms.get(source);
    const program =
      registered && usesShadowProgram(registered.spatial, source.alphaHash || source.alphaTest > 0)
        ? registered
        : undefined;
    if (!program && custom instanceof MeshDepthMaterial) return this.configure(source, custom);
    let material = this.materials.get(source);
    const useDepth = !program;
    if (!material || useDepth !== material instanceof MeshDepthMaterial) {
      material?.dispose();
      material = program ? maskedProgram(source, program, this) : new MeshDepthMaterial();
      source.addEventListener("dispose", this.release);
      this.materials.set(source, material);
    }
    if (material instanceof MeshDepthMaterial) return this.configure(source, material);
    material.visible = source.visible;
    material.side = source.shadowSide ?? shadowSides[source.side];
    material.alphaHash = source.alphaHash;
    material.alphaTest = source.alphaTest;
    material.opacity = source.opacity;
    return material;
  };

  private configure(source: Material, depth: MeshDepthMaterial) {
    const original = source as MeshStandardMaterial;
    const map =
      source.alphaTest ||
      source.alphaHash ||
      source.userData.instanceCoverage ||
      landscapeSamples.get(source)?.foliage
        ? (original.map ?? null)
        : null;
    if (
      depth.map !== map ||
      depth.alphaMap !== original.alphaMap ||
      depth.displacementMap !== original.displacementMap
    )
      depth.needsUpdate = true;
    depth.map = map;
    depth.colorWrite = false;
    depth.visible = source.visible;
    depth.opacity = source.opacity;
    depth.alphaTest = source.alphaToCoverage ? 0.5 : source.alphaTest;
    depth.alphaHash = source.alphaHash;
    depth.side = source.shadowSide ?? shadowSides[source.side];
    depth.alphaMap = original.alphaMap;
    depth.displacementMap = original.displacementMap;
    depth.displacementScale = original.displacementScale;
    depth.displacementBias = original.displacementBias;
    depth.wireframe = original.wireframe;
    depth.clippingPlanes = source.clipShadows ? source.clippingPlanes : null;
    depth.clipIntersection = source.clipIntersection;
    return depth;
  }

  private add(casters: readonly Caster[], camera: Camera) {
    for (const { mesh, root } of casters) {
      this.roots.add(root);
      crowds.get(mesh)?.shadow(camera);
      mesh.layers.enable(depthLayer);
      if (this.renderer instanceof WebGLRenderer) {
        const source = mesh.material;
        this.originals.set(mesh, source);
        // Both spot and cube faces compare projected depth. A coverage material
        // supplied by ViewMaterials also applies the current cutaway and instance attributes.
        mesh.material = Array.isArray(source)
          ? source.map((slot) => this.depth(slot))
          : this.depth(source, mesh.customDepthMaterial);
      }
    }
  }

  private restore(mesh: Mesh) {
    mesh.layers.disable(depthLayer);
    crowds.get(mesh)?.restore();
  }

  private region(depth: ShadowDepth, x: number, y: number, width: number, height: number) {
    const { target } = depth;
    depth.init(this.renderer);
    target.viewport.set(x, y, width, height);
    target.scissor.copy(target.viewport);
    this.renderer.setRenderTarget(target as WebGLRenderTarget);
  }

  /** Restore only the pixels overwritten by the last dynamic pass. */
  copy(
    from: ShadowDepth,
    sourceTile: ShadowTile,
    to: ShadowDepth,
    tile: ShadowTile,
    pixels?: Box3,
  ) {
    if (pixels?.isEmpty()) return 0;
    const { renderer } = this;
    const size = shadowExtent(tile);
    const x = tile.x + tile.guard + (pixels?.min.x ?? 0);
    const y = tile.y + tile.guard + (pixels ? (this.blit ? size - pixels.max.y : pixels.min.y) : 0);
    const width = pixels ? pixels.max.x - pixels.min.x : size;
    const height = pixels ? pixels.max.y - pixels.min.y : size;
    const offsetX = sourceTile.x - tile.x;
    const offsetY = sourceTile.y - tile.y;
    if (renderer instanceof WebGLRenderer) {
      const gl = renderer.getContext() as WebGL2RenderingContext;
      const { state } = renderer;
      // Keep the destination bound for the next draw. The blit rectangle
      // already limits writes to the previous dynamic silhouette.
      this.region(to, tile.x + tile.guard, tile.y + tile.guard, size, size);
      const read = state.getBoundFramebuffer(gl.READ_FRAMEBUFFER);
      state.bindFramebuffer(gl.READ_FRAMEBUFFER, from.readFramebuffer);
      try {
        gl.blitFramebuffer(
          x + offsetX,
          y + offsetY,
          x + offsetX + width,
          y + offsetY + height,
          x,
          y,
          x + width,
          y + height,
          gl.DEPTH_BUFFER_BIT,
          gl.NEAREST,
        );
      } finally {
        state.bindFramebuffer(gl.READ_FRAMEBUFFER, read);
      }
    } else {
      this.region(to, x, y, width, height);
      if (!pixels && tile.size === from.side && from.side === to.side) {
        // WebGPU requires copies of depth textures to cover an entire subresource.
        renderer.copyTextureToTexture(from.texture, to.texture);
        return from.bytes;
      }
      this.blit!.draw(renderer, from.target, offsetX, offsetY);
    }
    return width * height * 4;
  }

  draw(
    camera: Camera,
    depth: ShadowDepth,
    tile: ShadowTile,
    clear: boolean,
    subset: readonly Caster[],
    additional?: readonly Caster[],
  ) {
    const { renderer, scene } = this;
    const size = shadowExtent(tile);
    this.region(depth, tile.x + tile.guard, tile.y + tile.guard, size, size);
    if (clear) {
      if (this.blit && !(renderer instanceof WebGLRenderer)) this.blit.draw(renderer);
      else renderer.clearDepth();
    }
    if (!subset.length && !additional?.length) return;
    const mask = camera.layers.mask;
    camera.layers.set(depthLayer);
    try {
      this.add(subset, camera);
      if (additional?.length) this.add(additional, camera);
      for (const root of this.roots) scene.children.push(root);
      if (this.measured) {
        const info = renderer.info.render;
        const gl = renderer instanceof WebGLRenderer;
        const reset = gl && renderer.info.autoReset;
        const before = reset ? 0 : "drawCalls" in info ? info.drawCalls : info.calls;
        const triangles = reset ? 0 : info.triangles;
        renderer.render(scene, camera);
        this.draws += ("drawCalls" in info ? info.drawCalls : info.calls) - before;
        this.triangles += info.triangles - triangles;
      } else renderer.render(scene, camera);
    } finally {
      camera.layers.mask = mask;
      for (const caster of subset) this.restore(caster.mesh);
      if (additional) for (const caster of additional) this.restore(caster.mesh);
      for (const [mesh, material] of this.originals) mesh.material = material;
      this.originals.clear();
      this.roots.clear();
      scene.children.length = 0;
    }
  }

  end() {
    if (this.blit && !(this.renderer instanceof WebGLRenderer))
      this.renderer.setRenderObjectFunction(this.renderObject!);
    this.renderer.autoClear = this.autoClear;
    this.renderer.setRenderTarget(
      this.previousTarget as WebGLRenderTarget | null,
      this.previousLayer,
      this.previousMip,
    );
    this.scene.overrideMaterial = null;
    this.previousTarget = null;
  }

  dispose() {
    for (const target of this.materials.keys()) this.release({ target });
    this.scene.dispose();
  }
}
