import type { EntityId, World } from "@takten/ecs";
import { Outline3D, type OutlineStyle3D } from "@takten/graphics3d";
import type { ModelPart3D } from "@takten/assets";
import {
  BufferGeometry,
  Color,
  DataTexture,
  FloatType,
  InstancedBufferAttribute,
  InstancedMesh,
  Mesh,
  NearestFilter,
  RGBAFormat,
  Scene,
  type Camera,
  type Material,
  type Object3D,
  type RenderTarget,
  type RenderTargetOptions,
  type Texture,
  type WebGLRenderer,
} from "three";
import type { WebGPURenderer } from "three/webgpu";
import type { PhysicalResourceLedger } from "@takten/render";
import { meshParts } from "./modelLoader";
import type { ModelInstance } from "./models";
import type { Drawable } from "./instances";
import { spatialDepthTexture } from "./depth";
import type { SurfaceGeometry } from "./surface";
import { bytesOf } from "./measure";
import { skinAttributes } from "./crowd";

interface Draw {
  readonly mesh: Mesh;
  readonly material: Material;
  readonly style: OutlineStyle3D;
  readonly ranges?: readonly ModelPart3D[];
  readonly instance?: { batch: InstancedMesh; index: number };
}

export interface ViewOutlines {
  readonly draws: readonly Draw[];
  readonly styles: readonly OutlineStyle3D[];
  readonly jump: number;
}

/** Resolve the current view after color admission and material binding. A collapsed
 * batch retains its source meshes, including multiple parts owned by one entity. */
export function selectOutlines(
  active: ReadonlyMap<World, ReadonlyMap<EntityId, OutlineStyle3D>>,
  draws: readonly Drawable[],
  camera: Camera,
  game: World,
  inView: (mesh: Mesh) => boolean,
): ViewOutlines | undefined {
  const selected: Draw[] = [];
  let maxWidth = 0;
  const styles = new Map<OutlineStyle3D, boolean>();
  function add(
    mesh: Mesh,
    material: Material | Material[],
    style: OutlineStyle3D,
    world: World,
    instance?: Draw["instance"],
  ) {
    if (
      Array.isArray(material) ||
      !material.visible ||
      material.transparent ||
      !material.depthWrite ||
      mesh.geometry.index?.count === 0 ||
      mesh.geometry.drawRange.count === 0 ||
      (!instance?.batch.geometry.hasAttribute("tkClipTime") && !inView(mesh))
    )
      return;
    const ranges = style.part
      ? meshParts.get(mesh)?.filter((range) => range.part === style.part)
      : undefined;
    if (style.part && !ranges?.length) return;
    maxWidth = Math.max(maxWidth, style.widthPixels);
    const entire =
      ranges?.length === 1 &&
      ranges[0]!.start === 0 &&
      ranges[0]!.count ===
        (mesh.geometry.index?.count ?? mesh.geometry.getAttribute("position").count);
    selected.push({ mesh, material, style, ranges: entire ? undefined : ranges, instance });
    styles.set(style, world === game);
  }
  function validate(root: Object3D, entity: EntityId, style: OutlineStyle3D) {
    if (!style.part || style.scope !== "self") return;
    const model: ModelInstance | undefined = root.userData.modelInstance;
    if (!model) throw new Error(`[render-pixi] entity ${entity} Outline3D.part requires a Model3D`);
    model.validatePart(style.part, entity);
  }
  for (const { root, members, terrain, billboard } of draws) {
    if (!root.visible || terrain || billboard || root.userData.particles) continue;
    const world: World = root.userData.world;
    const requests = active.get(world);
    if (!requests) continue;
    if (members && root instanceof Mesh) {
      if (!root.layers.test(camera.layers)) continue;
      for (let index = 0; index < members.length; index++) {
        const { mesh, entity, draw } = members[index]!;
        const style = requests.get(entity);
        if (!style || draw.billboard || draw.terrain) continue;
        validate(draw.root, entity, style);
        add(
          mesh,
          root.material,
          style,
          world,
          root instanceof InstancedMesh ? { batch: root, index } : undefined,
        );
      }
    } else {
      const entity: EntityId = root.userData.entity;
      const style = requests.get(entity);
      if (!style) continue;
      validate(root, entity, style);
      root.traverseVisible((mesh) => {
        if (mesh instanceof Mesh && mesh.layers.test(camera.layers))
          add(mesh, mesh.material, style, world);
      });
    }
  }
  if (!selected.length) return;
  const sorted = Array.from(styles.keys()).sort(
    (a, b) =>
      a.priority - b.priority || Number(styles.get(a)) - Number(styles.get(b)) || b.owner - a.owner,
  );
  const jump = 1 << (31 - Math.clz32(Math.ceil(maxWidth)));
  return { draws: selected, styles: sorted, jump };
}

export interface OutlineField {
  readonly seeds: Texture;
  readonly selectedDepth: Texture;
  readonly sceneDepth: Texture;
  readonly palette: DataTexture;
}

export interface OutlineFlood {
  draw(input: Texture, step: number): void;
  dispose(): void;
}

type Target<T> = new (width: number, height: number, options: RenderTargetOptions) => T;

function rangeView({ mesh, material, instance, ranges }: Draw) {
  const source = mesh.geometry;
  const geometry = new BufferGeometry();
  geometry.setIndex(source.index);
  for (const [name, attribute] of Object.entries(source.attributes))
    geometry.setAttribute(name, attribute);
  if (!instance?.batch.geometry.hasAttribute("tkClipTime"))
    geometry.morphAttributes = source.morphAttributes;
  geometry.morphTargetsRelative = source.morphTargetsRelative;
  geometry.setDrawRange(source.drawRange.start, source.drawRange.count);
  if (ranges) for (const { start, count } of ranges) geometry.addGroup(start, count, 0);
  const row = instance?.batch.geometry.hasAttribute("tkCoverage")
    ? new InstancedBufferAttribute(new Float32Array(2), 2)
    : undefined;
  if (row) geometry.setAttribute("tkCoverage", row);
  const baked = !!instance?.batch.geometry.hasAttribute("tkClipTime");
  const skin = instance?.batch.geometry.hasAttribute("tkSkinRow")
    ? skinAttributes(geometry, new Float32Array(baked ? 9 : 13), baked)
    : undefined;
  const proxy = instance ? new InstancedMesh(geometry, material, 1) : undefined;
  return {
    proxy,
    source,
    geometry,
    row,
    skin,
    ranges,
    id: undefined as number | undefined,
    dispose(ledger?: PhysicalResourceLedger) {
      if (this.id !== undefined) ledger?.release(this.id);
      proxy?.dispose();
      geometry.setIndex(null);
      for (const name of Object.keys(source.attributes)) geometry.deleteAttribute(name);
      geometry.morphAttributes = {};
      geometry.dispose();
    },
  };
}

/** Only the range list and the selected instance row belong to the mask.
 * Position, index, skin, morph and all custom vertex data stay with the live draws. */
export class OutlineTargets<T extends RenderTarget> {
  private readonly mask: T;
  private readonly scratch?: T;
  private previous: readonly OutlineStyle3D[] = [];
  private readonly scene = new Scene();
  private readonly color = new Color();
  private readonly values = new Float32Array(2 * Outline3D.capacity * 8);
  private readonly palette = new DataTexture(
    this.values,
    2,
    2 * Outline3D.capacity,
    RGBAFormat,
    FloatType,
  );
  private readonly views = new Map<Mesh, ReturnType<typeof rangeView>>();
  private readonly used = new Set<Mesh>();
  private id?: number;
  readonly bytes: number;
  readonly depthBytes: number;

  constructor(
    Target: Target<T>,
    width: number,
    height: number,
    reversed: boolean,
    readonly flood: boolean,
  ) {
    const filter = { minFilter: NearestFilter, magFilter: NearestFilter } as const;
    this.mask = new Target(width, height, {
      ...filter,
      depthTexture: spatialDepthTexture(width, height, reversed),
    });
    if (flood) this.scratch = new Target(width, height, { ...filter, depthBuffer: false });
    this.scene.matrixWorldAutoUpdate = false;
    this.depthBytes = bytesOf(this.mask.depthTexture!);
    this.bytes =
      this.depthBytes +
      bytesOf(this.mask.texture) +
      (this.scratch ? bytesOf(this.scratch.texture) : 0) +
      bytesOf(this.palette);
  }

  track(ledger: PhysicalResourceLedger) {
    if (!ledger.isLive(this.id))
      this.id = ledger.create({
        resourceClass: "target",
        owner: "spatial.view.outlines",
        bytes: this.bytes,
        pass: "world3D",
      });
    for (const view of this.views.values()) {
      if (view.proxy && !ledger.isLive(view.id))
        view.id = ledger.create({
          resourceClass: "buffer",
          owner: "spatial.outline.instance",
          bytes:
            view.proxy.instanceMatrix.array.byteLength +
            (view.row?.array.byteLength ?? 0) +
            (view.skin?.array.byteLength ?? 0),
          pass: "world3D",
        });
    }
  }

  private range(draw: Draw, ledger?: PhysicalResourceLedger) {
    const { mesh, instance, ranges } = draw;
    if (!instance && !ranges) return;
    this.used.add(mesh);
    let view = this.views.get(mesh);
    if (
      !view ||
      view.source !== mesh.geometry ||
      !!view.proxy !== !!instance ||
      !!view.row !== !!instance?.batch.geometry.hasAttribute("tkCoverage") ||
      !!view.skin !== !!instance?.batch.geometry.hasAttribute("tkSkinRow") ||
      view.geometry.hasAttribute("tkClipTime") !==
        !!instance?.batch.geometry.hasAttribute("tkClipTime") ||
      view.ranges?.length !== ranges?.length ||
      view.ranges?.some((range, i) => range !== ranges?.[i])
    ) {
      view?.dispose(ledger);
      view = rangeView(draw);
      this.views.set(mesh, view);
    }
    if (instance && view.proxy) {
      // Preserve the submitted batch origin and float32 offsets. Folding them
      // into a single model matrix can move a fragment behind its own depth.
      const { batch, index } = instance;
      const { proxy, row } = view;
      proxy.matrixWorld.copy(batch.matrixWorld);
      const matrix = proxy.instanceMatrix;
      const start = index * 16;
      for (let i = 0; i < 16; i++) {
        if (matrix.array[i] === batch.instanceMatrix.array[start + i]) continue;
        matrix.copyAt(0, batch.instanceMatrix, index);
        matrix.needsUpdate = true;
        break;
      }
      if (view.skin) {
        const values = batch.geometry.getAttribute("tkSkinRow").array;
        const start = view.skin.stride * index;
        for (let i = 0; i < view.skin.stride; i++) {
          if (values[start + i] === view.skin.array[i]) continue;
          view.skin.array[i] = values[start + i]!;
          view.skin.needsUpdate = true;
        }
      }
      if (row) {
        const original = batch.geometry.getAttribute("tkCoverage");
        if (row.getX(0) !== original.getX(index) || row.getY(0) !== original.getY(index)) {
          row.setXY(0, original.getX(index), original.getY(index));
          row.needsUpdate = true;
        }
      }
    }
    return view;
  }

  render(
    renderer: WebGLRenderer | WebGPURenderer,
    bind: (target: T) => void,
    camera: Camera,
    geometry: SurfaceGeometry<T>,
    selection: ViewOutlines,
    sceneDepth: Texture,
    ledger?: PhysicalResourceLedger,
  ): OutlineField {
    const { scene, mask, scratch, values } = this;
    const ranks = new Map<OutlineStyle3D, number>();
    let changed = false;
    for (const style of selection.styles) {
      const previous = this.previous[ranks.size];
      const i = ranks.size * 8;
      if (
        previous?.color !== style.color ||
        previous.widthPixels !== style.widthPixels ||
        previous.opacity !== style.opacity ||
        previous.occludedOpacity !== style.occludedOpacity
      ) {
        this.color.setHex(style.color).toArray(values, i);
        values[i + 3] = style.widthPixels;
        values[i + 4] = style.opacity;
        values[i + 5] = style.occludedOpacity;
        changed = true;
      }
      ranks.set(style, ranks.size + 1);
    }
    this.previous = selection.styles;
    if (changed) this.palette.needsUpdate = true;
    const alpha = renderer.getClearAlpha();
    renderer.getClearColor(this.color);
    const shadows = renderer.shadowMap.enabled;
    const lighting = "lighting" in renderer && renderer.lighting.enabled;
    const autoClear = renderer.autoClear;
    const borrowed: {
      mesh: Mesh;
      geometry: BufferGeometry;
      material: Material | Material[];
      layers: number;
      visible: boolean;
      children: Object3D[];
      frustumCulled: boolean;
      renderOrder: number;
    }[] = [];
    this.used.clear();
    try {
      for (const draw of selection.draws) {
        const { material, style } = draw;
        const selected = this.range(draw, ledger);
        const mesh = selected?.proxy ?? draw.mesh;
        const rank = ranks.get(style)!;
        const variant = geometry.outlineMaterial(material, rank);
        borrowed.push({
          mesh,
          material: mesh.material,
          geometry: mesh.geometry,
          layers: mesh.layers.mask,
          visible: mesh.visible,
          children: mesh.children,
          frustumCulled: mesh.frustumCulled,
          renderOrder: mesh.renderOrder,
        });
        mesh.renderOrder = rank;
        if (selected) mesh.geometry = selected.geometry;
        mesh.material = draw.ranges ? [variant] : variant;
        mesh.children = [];
        mesh.layers.mask = camera.layers.mask;
        mesh.visible = true;
        mesh.frustumCulled = false;
        scene.children.push(mesh);
      }
      for (const [mesh, view] of this.views) {
        if (this.used.has(mesh)) continue;
        view.dispose(ledger);
        this.views.delete(mesh);
      }
      if (ledger?.tracking) this.track(ledger);
      if (lighting) renderer.lighting.enabled = false;
      renderer.shadowMap.enabled = false;
      renderer.autoClear = true;
      renderer.setClearColor(0, 0);
      bind(mask);
      renderer.render(scene, camera);
      let input = mask;
      // Keep the original depth attachment intact. The display pass folds in the final 1px hop.
      renderer.autoClear = false;
      for (let step = selection.jump; step > 1; step >>= 1) {
        const output = input === mask ? scratch! : mask;
        bind(output);
        geometry.jump(input.texture, step);
        input = output;
      }
      return {
        seeds: input.texture,
        selectedDepth: mask.depthTexture!,
        sceneDepth,
        palette: this.palette,
      };
    } finally {
      for (const original of borrowed) {
        const { mesh } = original;
        mesh.material = original.material;
        mesh.geometry = original.geometry;
        mesh.children = original.children;
        mesh.layers.mask = original.layers;
        mesh.visible = original.visible;
        mesh.frustumCulled = original.frustumCulled;
        mesh.renderOrder = original.renderOrder;
      }
      scene.children.length = 0;
      renderer.autoClear = autoClear;
      renderer.setClearColor(this.color, alpha);
      if (lighting) renderer.lighting.enabled = true;
      renderer.shadowMap.enabled = shadows;
    }
  }

  dispose(ledger?: PhysicalResourceLedger) {
    if (this.id !== undefined) ledger?.release(this.id);
    for (const view of this.views.values()) view.dispose(ledger);
    this.views.clear();
    this.mask.dispose();
    this.scratch?.dispose();
    this.palette.dispose();
  }
}
