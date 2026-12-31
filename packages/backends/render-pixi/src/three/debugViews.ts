import {
  LightClusters,
  lightingCandidates,
  type PhysicalResourceLedger,
  type RenderDebugMode,
} from "@takten/render";
import {
  AdditiveBlending,
  Color,
  DataTexture,
  Material,
  Mesh,
  MeshBasicMaterial,
  RGBAFormat,
  RedFormat,
  UnsignedByteType,
  Vector4,
  WebGLRenderer,
  type Camera,
  type RenderTarget,
  type RenderTargetOptions,
  type Scene,
  type Texture,
} from "three";
import type { MeshBasicNodeMaterial, WebGPURenderer } from "three/webgpu";
import { bytesOf, ViewAttachments } from "./measure";
import { CascadedShadow } from "./cascades";
import { lightingView } from "./lightingView";

const { columns, rows, slices } = LightClusters;
const modes: RenderDebugMode[] = [
  "normal",
  "roughness",
  "metalness",
  "linearDepth",
  "shadowCascades",
  "lightClusters",
  "overdraw",
  "aoBentNormal",
  "ssil",
  "ssr",
  "albedo",
  "mipDensity",
  "wireframe",
];

type TargetClass<T extends RenderTarget> = new (
  width: number,
  height: number,
  options: RenderTargetOptions,
) => T;
type DebugMaterial = MeshBasicMaterial | MeshBasicNodeMaterial;
type Renderer = WebGLRenderer | WebGPURenderer;

export type DebugFactory = <T extends RenderTarget>(
  renderer: Renderer,
  Target: TargetClass<T>,
  bind: (target: T) => void,
) => DebugViews<T>;

interface DebugUniforms {
  readonly grid: Texture;
  readonly clip: Vector4;
  readonly controls: Vector4;
  readonly ends: Vector4;
  readonly fades: Vector4;
}

interface DebugPass {
  mipMaterial(map: Texture | null): DebugMaterial;
  composite(surface: RenderTarget, color: Texture, extra: Texture): void;
  dispose(): void;
}

function surface(base: MeshBasicMaterial, mip: boolean, pass: DebugPass) {
  const material = mip ? pass.mipMaterial(base.map) : new MeshBasicMaterial();
  material.side = base.side;
  material.toneMapped = false;
  material.map = base.map ?? null;
  if (!mip) {
    material.alphaMap = base.alphaMap;
    material.vertexColors = base.vertexColors;
    material.alphaTest = base.alphaTest;
  }
  return material;
}

/** One instance per device. Every diagnostic draw ends before picking or another view starts. */
export class DebugViews<T extends RenderTarget> {
  private readonly values = new Uint8Array(columns * rows * slices);
  private readonly grid = new DataTexture(this.values, columns, rows * slices, RedFormat);
  private readonly clip = new Vector4();
  private readonly controls = new Vector4();
  private readonly ends = new Vector4();
  private readonly fades = new Vector4();
  private readonly wire = new MeshBasicMaterial({
    wireframe: true,
    color: 0x55ffff,
    depthTest: false,
    depthWrite: false,
  });
  private readonly count = new MeshBasicMaterial({
    // One unorm8 step per fragment. Normalize in the composite so 17+ stays distinguishable.
    color: new Color(1 / 255, 0, 0),
    transparent: true,
    blending: AdditiveBlending,
    depthWrite: false,
    depthTest: false,
  });
  private scratch?: { target: T; attachments: ViewAttachments };
  private readonly materials = new Map<Material, DebugMaterial>();
  private readonly pass: DebugPass;
  private mode?: RenderDebugMode;

  constructor(
    private readonly renderer: Renderer,
    private readonly Target: TargetClass<T>,
    private readonly bind: (target: T) => void,
    create: (params: DebugUniforms) => DebugPass,
  ) {
    this.pass = create({
      grid: this.grid,
      clip: this.clip,
      controls: this.controls,
      ends: this.ends,
      fades: this.fades,
    });
  }

  get targetBytes() {
    return this.scratch?.attachments.bytes ?? 0;
  }

  track(ledger?: PhysicalResourceLedger) {
    if (ledger?.tracking) this.scratch?.attachments.track(ledger);
  }

  private releaseScratch(ledger?: PhysicalResourceLedger) {
    if (!this.scratch) return;
    this.scratch.attachments.release(ledger);
    this.scratch.target.dispose();
    this.scratch = undefined;
  }

  private releaseMaterials() {
    for (const material of this.materials.values()) material.dispose();
    this.materials.clear();
  }

  draw(
    mode: RenderDebugMode,
    scene: Scene,
    camera: Camera,
    display: T,
    prepass: T,
    color: Texture,
    reflection?: Texture,
    bent?: Texture,
    bounce?: Texture,
    ledger?: PhysicalResourceLedger,
  ) {
    const { renderer } = this;
    if (this.mode !== mode) {
      this.releaseMaterials();
      this.releaseScratch(ledger);
      this.mode = mode;
    }
    let extra: Texture = this.grid;
    if (mode === "albedo" || mode === "mipDensity" || mode === "wireframe" || mode === "overdraw") {
      const { background, overrideMaterial } = scene;
      const { autoClear } = renderer;
      const clear = renderer.getClearColor(new Color());
      const alpha = renderer.getClearAlpha();
      const shadows = renderer.shadowMap.enabled;
      const originals = new Map<Mesh, Material | Material[]>();
      const used = new Set<Material>();
      const replace = (source: Material) => {
        used.add(source);
        let diagnostic = this.materials.get(source);
        const base = source as MeshBasicMaterial;
        if (
          !diagnostic ||
          diagnostic.map !== (base.map ?? null) ||
          diagnostic.side !== source.side ||
          (mode === "albedo" &&
            (diagnostic.alphaMap !== base.alphaMap ||
              diagnostic.vertexColors !== base.vertexColors))
        ) {
          diagnostic?.dispose();
          diagnostic = surface(base, mode === "mipDensity", this.pass);
          this.materials.set(source, diagnostic);
        }
        if (mode === "albedo") {
          if (base.color) diagnostic.color.copy(base.color);
          diagnostic.alphaTest = base.alphaTest;
        }
        return diagnostic;
      };
      try {
        renderer.shadowMap.enabled = false;
        scene.background = null;
        renderer.autoClear = true;
        const { width, height } = display;
        if (this.scratch?.target.width !== width || this.scratch.target.height !== height) {
          this.releaseScratch(ledger);
          const target = new this.Target(width, height, {
            format:
              mode === "overdraw" && renderer instanceof WebGLRenderer ? RedFormat : RGBAFormat,
            type: UnsignedByteType,
            depthBuffer: mode === "albedo" || mode === "mipDensity",
          });
          const attachments = new ViewAttachments();
          const depth = target.depthBuffer ? width * height * 4 : 0;
          attachments.add("spatial.view.debug", bytesOf(target.texture) + depth);
          this.scratch = { target, attachments };
          this.track(ledger);
        }
        this.bind(this.scratch.target);
        renderer.setClearColor(0, 0);
        extra = this.scratch.target.texture;
        if (mode === "overdraw") {
          scene.overrideMaterial = this.count;
        } else if (mode === "wireframe") {
          scene.overrideMaterial = this.wire;
        } else {
          scene.overrideMaterial = null;
          scene.traverseVisible((mesh) => {
            if (!(mesh instanceof Mesh)) return;
            originals.set(mesh, mesh.material);
            mesh.material = Array.isArray(mesh.material)
              ? mesh.material.map(replace)
              : replace(mesh.material);
          });
        }
        renderer.render(scene, camera);
      } finally {
        for (const [mesh, material] of originals) mesh.material = material;
        for (const [key, material] of this.materials)
          if (!used.has(key)) {
            material.dispose();
            this.materials.delete(key);
          }
        this.bind(display);
        renderer.setClearColor(clear, alpha);
        renderer.autoClear = autoClear;
        renderer.shadowMap.enabled = shadows;
        scene.background = background;
        scene.overrideMaterial = overrideMaterial;
      }
    }
    const view = lightingView(scene);
    const report = view?.diagnostic?.report;
    const clusters = report?.clusters;
    const shadow = view?.sun?.shadow;
    this.ends.setScalar(0);
    this.fades.setScalar(0);
    // Only boundaries between two live cascades can introduce another color.
    if (mode === "shadowCascades" && view?.sun?.castShadow && shadow instanceof CascadedShadow)
      for (let i = 0; i < shadow.count - 1; i++) {
        this.ends.setComponent(i, shadow.slices[i]!.y);
        this.fades.setComponent(i, shadow.slices[i]!.z);
      }
    if (mode === "lightClusters") {
      const limit = Math.max(1, report?.lightLimit ?? 1);
      const encode = (count: number) => Math.round(255 * Math.min(1, count / limit));
      if (!report || !clusters) {
        this.values.fill(report ? encode(lightingCandidates(report, 0, 0).length) : 0);
      } else {
        const { masks, words, slots } = clusters;
        const binned = new Set(slots);
        const direct = lightingCandidates(report, 0, 0).filter(
          (index) => !binned.has(index),
        ).length;
        const tiles = columns * rows;
        for (let band = 0; band < slices; band++) {
          for (let tile = 0; tile < tiles; tile++) {
            let count = direct;
            for (let i = 0; i < words; i++) {
              let bits = masks[tile * words + i]! & masks[(tiles + band) * words + i]!;
              while (bits) {
                bits &= bits - 1;
                count++;
              }
            }
            const row = rows - 1 - Math.floor(tile / columns);
            this.values[band * tiles + row * columns + (tile % columns)] = encode(count);
          }
        }
      }
      this.grid.needsUpdate = true;
    }
    const signal =
      mode === "aoBentNormal"
        ? bent
        : mode === "ssil"
          ? bounce
          : mode === "ssr"
            ? reflection
            : undefined;
    if (signal) extra = signal;
    const lens = camera as Camera & { near: number; far: number };
    this.clip.set(
      lens.near,
      lens.far,
      Number(camera.projectionMatrix.elements[15]),
      Number(camera.reversedDepth),
    );
    this.controls.set(
      modes.indexOf(mode),
      clusters?.depthScale ?? 0,
      clusters?.depthBias ?? 0,
      Number(!!signal),
    );
    const autoClear = renderer.autoClear;
    try {
      if (mode === "wireframe") renderer.autoClear = false;
      this.pass.composite(prepass, color, extra);
    } finally {
      renderer.autoClear = autoClear;
    }
  }

  dispose(ledger?: PhysicalResourceLedger) {
    this.releaseMaterials();
    this.grid.dispose();
    this.count.dispose();
    this.wire.dispose();
    this.releaseScratch(ledger);
    this.pass.dispose();
  }
}
