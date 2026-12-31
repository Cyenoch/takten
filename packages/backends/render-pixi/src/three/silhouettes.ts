import type { ComponentSnapshot } from "@takten/ecs";
import type { Silhouette3D } from "@takten/graphics3d";
import {
  AlwaysStencilFunc,
  Color,
  GreaterDepth,
  LessEqualDepth,
  Material,
  Mesh,
  NoBlending,
  NormalBlending,
  NotEqualStencilFunc,
  ReplaceStencilOp,
  Scene,
  Vector4,
  type Camera,
  type Object3D,
  type RenderTarget,
  type WebGLRenderer,
} from "three";
import type { WebGPURenderer } from "three/webgpu";
import { stencilBits } from "./depth";
import type { SurfaceBackend } from "./surface";

export type Silhouette = ComponentSnapshot<typeof Silhouette3D.schema>;

interface Style {
  readonly tint: Vector4;
  readonly fill: Material;
}

interface Layer {
  readonly version: number;
  readonly visible: Material;
  readonly styles: Style[];
  readonly active: Map<string, Style>;
}

/** Compare against completed scene depth. A foreground drawn after the actor
 * must hide it just as a foreground submitted first would. */
export class Silhouettes<T extends RenderTarget> {
  private readonly scene = new Scene();
  private readonly layers = new Map<Material, Layer>();
  private readonly color = new Color();
  private readonly skip = new Material();

  constructor(private readonly backend: SurfaceBackend<T>) {
    this.scene.matrixWorldAutoUpdate = false;
    this.skip.visible = false;
  }

  private readonly retire = ({ target }: { target: Material }) => {
    target.removeEventListener("dispose", this.retire);
    const layer = this.layers.get(target)!;
    layer.visible.dispose();
    for (const style of layer.styles) style.fill.dispose();
    this.layers.delete(target);
  };

  private variant(source: Material, tint: Vector4, fill: boolean) {
    const material = this.backend.material(source, false, undefined, tint);
    const bit = stencilBits.silhouette;
    Object.assign(material, {
      transparent: fill,
      forceSinglePass: true,
      premultipliedAlpha: false,
      blending: fill ? NormalBlending : NoBlending,
      depthWrite: false,
      depthTest: true,
      // Three reverses the comparison itself on reversed-Z devices.
      depthFunc: fill ? GreaterDepth : LessEqualDepth,
      colorWrite: fill,
      stencilWrite: true,
      stencilRef: bit,
      stencilFunc: fill ? NotEqualStencilFunc : AlwaysStencilFunc,
      stencilFuncMask: bit,
      stencilWriteMask: bit,
      // A second occluded fragment must fail even if both limbs are behind the wall.
      stencilZPass: ReplaceStencilOp,
    });
    return material;
  }

  private material(source: Material, style?: Silhouette) {
    if (!source.visible) return this.skip;
    let layer = this.layers.get(source);
    if (layer && source.version !== layer.version) {
      this.retire({ target: source });
      layer = undefined;
    }
    if (!layer) {
      layer = {
        version: source.version,
        visible: this.variant(source, new Vector4(), false),
        styles: [],
        active: new Map(),
      };
      this.layers.set(source, layer);
      source.addEventListener("dispose", this.retire);
    }
    let material = layer.visible;
    if (style) {
      const key = style.color + ":" + style.opacity;
      let row = layer.active.get(key);
      if (!row) {
        row = layer.styles[layer.active.size];
        if (!row) {
          const tint = new Vector4();
          row = { tint, fill: this.variant(source, tint, true) };
          layer.styles.push(row);
        }
        const { r, g, b } = this.color.setHex(style.color);
        row.tint.set(r, g, b, style.opacity);
        layer.active.set(key, row);
      }
      material = row.fill;
    }
    material.opacity = source.opacity;
    material.alphaTest = source.alphaTest;
    material.alphaHash = source.alphaHash;
    return material;
  }

  draw(
    renderer: WebGLRenderer | WebGPURenderer,
    camera: Camera,
    selected: ReadonlyMap<Mesh, Silhouette>,
  ) {
    const { scene } = this;
    const { autoClear } = renderer;
    const shadows = renderer.shadowMap.enabled;
    const lighting = "lighting" in renderer && renderer.lighting.enabled;
    const originals: {
      mesh: Mesh;
      material: Material | Material[];
      children: Object3D[];
      style: Silhouette;
    }[] = [];
    try {
      renderer.autoClear = renderer.shadowMap.enabled = false;
      if (lighting) renderer.lighting.enabled = false;
      for (const [mesh, style] of selected) {
        const { material, children } = mesh;
        originals.push({ mesh, material, children, style });
        mesh.children = [];
        mesh.material = Array.isArray(material)
          ? material.map((m) => this.material(m))
          : this.material(material);
        scene.children.push(mesh);
      }
      renderer.render(scene, camera);
      for (const { mesh, material, style } of originals)
        mesh.material = Array.isArray(material)
          ? material.map((m) => this.material(m, style))
          : this.material(material, style);
      renderer.render(scene, camera);
    } finally {
      for (const { mesh, material, children } of originals) {
        mesh.material = material;
        mesh.children = children;
      }
      scene.children.length = 0;
      for (const layer of this.layers.values()) layer.active.clear();
      if (lighting) renderer.lighting.enabled = true;
      renderer.autoClear = autoClear;
      renderer.shadowMap.enabled = shadows;
    }
  }

  dispose() {
    for (const target of this.layers.keys()) this.retire({ target });
    this.skip.dispose();
  }
}
