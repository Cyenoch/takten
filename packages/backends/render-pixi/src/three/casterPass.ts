import type { SurfaceProgram } from "@takten/render";
import {
  BackSide,
  CubeDepthTexture,
  DepthTexture,
  DoubleSide,
  FrontSide,
  GreaterEqualCompare,
  LessEqualCompare,
  LinearFilter,
  Matrix3,
  Matrix4,
  MeshDepthMaterial,
  MeshStandardMaterial,
  OrthographicCamera,
  PointLight,
  Scene,
  ShaderLib,
  ShaderMaterial,
  Vector2,
  WebGLCubeRenderTarget,
  WebGLRenderer,
  WebGLRenderTarget,
  type Camera,
  type Material,
  type Mesh,
  type Object3D,
  type RenderTarget,
  type SpotLight,
} from "three";
import type { Renderer } from "three/webgpu";
import type { Caster } from "./casterInputs";
import { cutSample, installCut } from "./cutaway";
import { landscapeSamples } from "./landscape";
import { installLandscapeGL } from "./landscapeGL";

const shadowSides = [BackSide, FrontSide, DoubleSide] as const;
const depthLayer = 2;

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
  if (landscape) installLandscapeGL(material, landscape);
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
  draws = 0;
  triangles = 0;

  constructor() {
    this.scene.matrixWorldAutoUpdate = false;
  }

  prepareGL(renderer: WebGLRenderer, light: PointLight | SpotLight) {
    const { shadow } = light;
    shadow.autoUpdate = shadow.needsUpdate = false;
    if (shadow.map) return;
    const size = shadow.mapSize.x;
    const cube = light instanceof PointLight;
    const target = cube ? new WebGLCubeRenderTarget(size) : new WebGLRenderTarget(size, size);
    const depth = cube ? new CubeDepthTexture(size) : new DepthTexture(size, size);
    depth.compareFunction = renderer.capabilities.reversedDepthBuffer
      ? GreaterEqualCompare
      : LessEqualCompare;
    depth.magFilter = depth.minFilter = LinearFilter;
    // r188 also attaches CubeDepthTexture here; RenderTarget's declaration only names 2D images.
    target.depthTexture = depth as DepthTexture;
    shadow.map = target;
  }

  begin(
    renderer: WebGLRenderer | Renderer,
    scene: Scene | undefined,
    measured: boolean,
    view: Camera,
  ) {
    this.renderer = renderer;
    this.previousTarget = renderer.getRenderTarget();
    this.previousLayer = renderer.getActiveCubeFace();
    this.previousMip = renderer.getActiveMipmapLevel();
    this.autoClear = renderer.autoClear;
    this.measured = measured;
    this.displayView.copy(view.matrixWorldInverse);
    this.projection.copy(view.projectionMatrix);
    this.ortho.value = view instanceof OrthographicCamera;
    this.draws = this.triangles = 0;
    // WebGPU's ShadowNode supplies the complete override, including mask and position nodes.
    this.scene.overrideMaterial = scene?.overrideMaterial ?? null;
  }

  private readonly release = ({ target }: { target: Material }) => {
    target.removeEventListener("dispose", this.release);
    this.materials.get(target)?.dispose();
    this.materials.delete(target);
  };

  private readonly depth = (source: Material, custom?: Material) => {
    const registered = shadowPrograms.get(source);
    const program =
      registered &&
      !registered.spatial.color &&
      !registered.spatial.depth &&
      (source.alphaTest > 0 || registered.spatial.discards !== false)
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

  private add(casters: readonly Caster[]) {
    for (const { mesh, root } of casters) {
      this.roots.add(root);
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

  draw(
    camera: Camera,
    target: RenderTarget,
    face: number,
    clear: boolean,
    subset: readonly Caster[],
    additional?: readonly Caster[],
  ) {
    const { renderer, scene } = this;
    renderer.setRenderTarget(target as WebGLRenderTarget, face);
    if (!subset.length && !additional?.length) {
      if (clear) renderer.clearDepth();
      return;
    }
    const mask = camera.layers.mask;
    camera.layers.set(depthLayer);
    renderer.autoClear = clear;
    try {
      this.add(subset);
      if (additional?.length) this.add(additional);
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
      for (const caster of subset) caster.mesh.layers.disable(depthLayer);
      if (additional) for (const caster of additional) caster.mesh.layers.disable(depthLayer);
      for (const [mesh, material] of this.originals) mesh.material = material;
      this.originals.clear();
      this.roots.clear();
      scene.children.length = 0;
    }
  }

  end() {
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
