import type { PhysicalResourceLedger } from "@takten/render";
import {
  AlwaysStencilFunc,
  Color,
  EqualStencilFunc,
  HalfFloatType,
  Line,
  Material,
  Mesh,
  NearestFilter,
  NoBlending,
  Points,
  ReplaceStencilOp,
  Sprite,
  Vector2,
  type Camera,
  type MeshStandardMaterial,
  type Object3D,
  type RenderTarget,
  type Scene,
  type Texture,
  type WebGLRenderer,
} from "three";
import type { WebGPURenderer } from "three/webgpu";
import type { TargetFactory } from "./hiz";
import type { ScatteringProfile } from "./materials";
import { bytesOf, ViewAttachments } from "./measure";
import { spatialDepthTexture, stencilBits } from "./depth";

export interface ScatteringInputs extends ScatteringProfile {
  value: Texture | null;
}

const stencil = stencilBits.subsurface;
export const filterProfile = {
  depthWrite: false,
  depthTest: false,
  blending: NoBlending,
  stencilWrite: true,
  stencilRef: stencil,
  stencilFunc: EqualStencilFunc,
  stencilFuncMask: stencil,
  stencilWriteMask: 0,
} as const;

export class ScatteringTargets<T extends RenderTarget> {
  readonly source: T;
  readonly horizontal: T;
  readonly vertical: T;
  readonly depthBytes: number;
  private readonly attachments = new ViewAttachments();

  constructor(Target: TargetFactory<T>, width: number, height: number) {
    // Both filters test the same stencil without sampling the attached depth.
    const depthTexture = spatialDepthTexture(width, height, false, true);
    const options = {
      type: HalfFloatType,
      minFilter: NearestFilter,
      magFilter: NearestFilter,
      stencilBuffer: true,
      depthTexture,
    } as const;
    this.source = new Target(width, height, { ...options, count: 2 });
    this.horizontal = new Target(width, height, options);
    this.vertical = new Target(width, height, options);
    this.depthBytes = width * height * 4;
    this.attachments.add("spatial.view.subsurface.diffuseDepth", bytesOf(this.source.texture));
    this.attachments.add("spatial.view.subsurface.normalRadius", bytesOf(this.source.textures[1]!));
    this.attachments.add("spatial.view.subsurface.stencil", this.depthBytes);
    this.attachments.add("spatial.view.subsurface.horizontal", bytesOf(this.horizontal.texture));
    this.attachments.add("spatial.view.subsurface.vertical", bytesOf(this.vertical.texture));
  }

  get bytes() {
    return this.attachments.bytes;
  }

  track(ledger: PhysicalResourceLedger) {
    this.attachments.track(ledger);
  }

  dispose(ledger?: PhysicalResourceLedger) {
    this.attachments.release(ledger);
    this.vertical.dispose();
    this.horizontal.dispose();
    this.source.dispose();
  }
}

export interface ScatterFilter<T extends RenderTarget> {
  material(source: Material, radius?: number): Material;
  draw(targets: ScatteringTargets<T>, projection: Vector2): void;
  dispose(): void;
}

type Drawable = Mesh | Line | Points | Sprite;

/** Gather visible diffuse light. The main pass blends it before clearcoat, fog and MSAA. */
export class ScatteringPass<T extends RenderTarget> {
  private readonly previous = new Map<Drawable, Material | Material[]>();
  private readonly variants = new Map<
    Material,
    { material: Material; version: number; radius?: number }
  >();
  private readonly skip = new Material();
  private readonly color = new Color();
  private readonly projection = new Vector2();

  constructor(private readonly filter: ScatterFilter<T>) {
    this.skip.visible = false;
  }

  private readonly retire = (event: { target: Material }) => {
    const source = event.target;
    source.removeEventListener("dispose", this.retire);
    this.variants.get(source)?.material.dispose();
    this.variants.delete(source);
  };

  private variant(source: Material, radius?: number) {
    if (!source.visible || source.transparent || !source.depthWrite) return this.skip;
    let variant = this.variants.get(source);
    if (variant && (variant.version !== source.version || variant.radius !== radius)) {
      this.retire({ target: source });
      variant = undefined;
    }
    if (!variant) {
      const material = this.filter.material(source, radius);
      // An opaque occluder that passes the depth test clears the SSS bit, in either draw order.
      Object.assign(material, {
        blending: NoBlending,
        stencilWrite: true,
        stencilRef: radius ? stencil : 0,
        stencilFunc: AlwaysStencilFunc,
        stencilWriteMask: stencil,
        stencilZPass: ReplaceStencilOp,
      });
      variant = { material, version: source.version, radius };
      this.variants.set(source, variant);
      source.addEventListener("dispose", this.retire);
    }
    const { material } = variant;
    material.opacity = source.opacity;
    material.alphaTest = source.alphaTest;
    material.alphaHash = source.alphaHash;
    if (radius) {
      const from = source as MeshStandardMaterial;
      const to = material as MeshStandardMaterial;
      to.color = from.color;
      to.metalness = from.metalness;
      to.roughness = from.roughness;
      to.aoMapIntensity = from.aoMapIntensity;
      to.lightMapIntensity = from.lightMapIntensity;
    }
    return material;
  }

  render(
    renderer: WebGLRenderer | WebGPURenderer,
    scene: Scene,
    camera: Camera,
    targets: ScatteringTargets<T>,
    selected: ReadonlyMap<Material, ScatteringInputs>,
    roots?: Object3D[],
  ) {
    const { background, children } = scene;
    const { autoClear, autoClearDepth, autoClearStencil } = renderer;
    renderer.getClearColor(this.color);
    const alpha = renderer.getClearAlpha();
    const select = (material: Material) => this.variant(material, selected.get(material)?.radius);
    try {
      if (roots) scene.children = roots;
      scene.background = null;
      scene.traverseVisible((object) => {
        if (!(
          object instanceof Mesh ||
          object instanceof Line ||
          object instanceof Points ||
          object instanceof Sprite
        ))
          return;
        const source = object.material;
        this.previous.set(object, source);
        object.material =
          object instanceof Mesh
            ? Array.isArray(source)
              ? source.map(select)
              : select(source)
            : this.skip;
      });
      renderer.autoClear = renderer.autoClearDepth = renderer.autoClearStencil = true;
      renderer.setClearColor(0, 0);
      renderer.render(scene, camera);
      renderer.autoClearDepth = renderer.autoClearStencil = false;
      const matrix = camera.projectionMatrix.elements;
      this.filter.draw(
        targets,
        this.projection.set(matrix[5] * targets.source.height * 0.5, matrix[15]),
      );
      for (const inputs of selected.values()) inputs.value = targets.vertical.texture;
    } finally {
      for (const [mesh, original] of this.previous) mesh.material = original;
      this.previous.clear();
      renderer.autoClear = autoClear;
      renderer.autoClearDepth = autoClearDepth;
      renderer.autoClearStencil = autoClearStencil;
      renderer.setClearColor(this.color, alpha);
      scene.background = background;
      scene.children = children;
    }
  }

  dispose() {
    for (const source of this.variants.keys()) this.retire({ target: source });
    this.skip.dispose();
    this.filter.dispose();
  }
}
