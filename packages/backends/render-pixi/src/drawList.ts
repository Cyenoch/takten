import { Read, entitySlot, NULL_ENTITY, type EntityId, type World } from "@takten/ecs";
import type { App } from "@takten/core";
import { v2, type Mat2d, type Vec2 } from "@takten/math";
import {
  createGroupOf,
  DrawOrder,
  Render,
  showsLayer,
  SortGroup,
  SortOrigin,
  type DrawnPart,
  type DrawnSprite,
  type RenderApi,
  type TargetView,
  type View2D,
} from "@takten/render";
import {
  createFlashOf,
  Flash2D,
  ParallaxFrame,
  SquashedPictures,
  type ParallaxShifts,
} from "@takten/sprite";
import { DrawnTransforms, GlobalTransform2D } from "@takten/transform";
import { Container, Matrix } from "pixi.js";

import { canFlash, ColorMesh, setFlash, swapBytes, type FlashingNode } from "./batchNodes";
import { boundsOf, isOnTriangles } from "./bounds";
import { FadingGroup, FadingGroups } from "./groupFade";
import { PlainSprite, ShadedSprite, SpriteSequence } from "./shadedSprites";
import { shownPixelSize } from "./pixelPicture";

/** Components of one entity, back to front where their zIndex is the same. `Sprite` is the first. */
export const Part = {
  // Below 0 is behind everything else of the entity's `SortGroup`, whatever the zIndex.
  AfterImage: -2,
  Outline: -1,
  Sprite: 0,
  Polygon: 0.1,
  Primitive: 0.2,
  Mesh: 0.3,
  Skin: 0.32,
  Instances: 0.35,
  Line: 0.4,
  Trails: 0.44,
  ParticleInk: 0.445,
  Particles: 0.45,
  Text: 0.5,
  /** Plus less than 1 for the depth. */
  Tiles: 2,
} as const;

/** More than any slot of a World: an entity id keeps 16 bits for it. */
const VISUAL_SLOTS = 0x10000;

/**
 * How far outside the canvas something is still drawn, in logical pixels: less when it comes than when it goes, because
 * showing and hiding makes Pixi go through the layer again.
 */
const ENTER = 32;
const LEAVE = 96;

/** Takes the place of `updateLocalTransform` where `place` has written the matrix already. */
const keepMatrix = (): void => {};

/**
 * Puts a Pixi object where a matrix says. `setFromMatrix` would take the matrix apart into rotation, scale and skew,
 * for Pixi to put it together again. Such an object must not be moved in any other way.
 */
export function place(node: Container, { a, b, c, d, tx, ty }: Readonly<Mat2d>): void {
  if (node.updateLocalTransform !== keepMatrix) node.updateLocalTransform = keepMatrix;
  const own = node.localTransform;
  if (own.a === a && own.b === b && own.c === c && own.d === d && own.tx === tx && own.ty === ty) {
    return;
  }
  own.set(a, b, c, d, tx, ty);
  node._onUpdate();
}

/** Tools can still ask where it is, and showing it again makes Pixi read the matrix. */
function hide({ hidden }: Layer, node: Container, at: Readonly<Mat2d>, owner: EntityId): void {
  if (node.visible) node.visible = false;
  node.localTransform.set(at.a, at.b, at.c, at.d, at.tx, at.ty);
  hidden.nodes.push(node);
  hidden.owners.push(owner);
}

/** Mirrors what is drawn with `m` in its own axes. */
export function flip(m: Mat2d, flipX: boolean, flipY: boolean): void {
  if (flipX) {
    m.a = -m.a;
    m.b = -m.b;
  }
  if (flipY) {
    m.c = -m.c;
    m.d = -m.d;
  }
}

/** How far a picture gets from its anchor. */
export function reachOf(anchorX: number, anchorY: number, width: number, height: number): number {
  const x = Math.max(Math.abs(anchorX), Math.abs(1 - anchorX)) * width;
  const y = Math.max(Math.abs(anchorY), Math.abs(1 - anchorY)) * height;
  return Math.sqrt(x * x + y * y);
}

/** Culling radius around a sprite's anchor, tightened to `texture.trim` when present. */
export function spriteReach(
  anchorX: number,
  anchorY: number,
  texture: {
    readonly orig: { readonly width: number; readonly height: number };
    readonly trim?: {
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
    };
  },
  logicalSize?: { readonly width: number; readonly height: number },
): number {
  const { trim, orig } = texture;
  if (!trim) {
    return reachOf(
      anchorX,
      anchorY,
      logicalSize?.width ?? orig.width,
      logicalSize?.height ?? orig.height,
    );
  }
  const minX = trim.x - anchorX * orig.width;
  const maxX = minX + trim.width;
  const minY = trim.y - anchorY * orig.height;
  const maxY = minY + trim.height;
  return Math.hypot(
    Math.max(Math.abs(minX), Math.abs(maxX)),
    Math.max(Math.abs(minY), Math.abs(maxY)),
  );
}

/** Particles and after-images have left it. */
const staysWithEntity = (part: number): boolean =>
  part !== Part.Particles &&
  part !== Part.ParticleInk &&
  part !== Part.Trails &&
  part !== Part.AfterImage;

interface Shifted {
  entity: EntityId;
  node: Container;
  x: number;
  y: number;
  root: EntityId;
  radius: number;
  /** 0: does not go from pixel to pixel. */
  step: number;
}

interface Nodes {
  readonly nodes: Container[];
  /** The entities they are pictures of; `NULL_ENTITY` for what tools do not know, like outlines. */
  readonly owners: EntityId[];
}

/** Where a node is in the lists of a layer. */
interface Place {
  readonly from: Nodes;
  readonly i: number;
  readonly layer: number;
}

interface Layer extends Nodes {
  readonly container: Container;
  readonly byY: boolean;
  readonly onScreen: boolean;
  readonly order: DrawOrder;
  /** Also for what tools do not know. */
  readonly entities: EntityId[];
  readonly presentation: boolean[];
  mixed: boolean;
  /** What `order` was given, in that order. */
  readonly parts: number[];
  /** What no view shows, or is in an invisible group. */
  readonly hidden: Nodes;
  readonly fading: FadingGroups;
  readonly views: LayerViews;
  readonly sorted: number[];
  indices(view?: View2D): readonly number[];
  readonly fullResolution: boolean;
  /** The `pixelSize` of everything that shows it, or 0. */
  step: number;
}

const CANVAS: Readonly<Mat2d> = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };

class Seer {
  matrix = CANVAS;
  viewport: View2D["viewport"] = { x: 0, y: 0, width: 0, height: 0 };
  scale = 1;
  readonly sorted: number[] = [];
  readonly switches: Container[] = [];
  group?: Container;

  set(matrix: Readonly<Mat2d>, viewport: View2D["viewport"]): void {
    this.matrix = matrix;
    this.viewport = viewport;
    this.scale = Math.max(Math.hypot(matrix.a, matrix.c), Math.hypot(matrix.b, matrix.d));
  }

  same(matrix: Readonly<Mat2d>, viewport: View2D["viewport"]): boolean {
    const m = this.matrix;
    const v = this.viewport;
    return (
      m.a === matrix.a &&
      m.b === matrix.b &&
      m.c === matrix.c &&
      m.d === matrix.d &&
      m.tx - v.x === matrix.tx - viewport.x &&
      m.ty - v.y === matrix.ty - viewport.y &&
      v.width === viewport.width &&
      v.height === viewport.height
    );
  }

  intersects(x: number, y: number, radius: number, margin: number): boolean {
    const { matrix: v, viewport, scale } = this;
    const left = v.a * x + v.c * y + v.tx - viewport.x;
    const top = v.b * x + v.d * y + v.ty - viewport.y;
    const r = radius * scale + margin;
    return left > -r && top > -r && left < viewport.width + r && top < viewport.height + r;
  }
}

/** Retain the results of the layer's culling pass in draw order. Identical projections share a list. */
class LayerViews {
  /** A sync may attach a subtree directly to the layer, outside the sorted draw list. */
  readonly direct = new Set<Container>();
  readonly seers: Seer[] = [];
  count = 0;
  private readonly offsets: number[] = [];
  private readonly matches: Seer[] = [];
  private active?: Seer;
  private separate = true;

  constructor(layer: Container | undefined) {
    if (!layer) return;
    const added = (node: Container) => {
      if (!(node instanceof FadingGroup)) this.direct.add(node);
    };
    for (const child of layer.children) added(child);
    layer.on("childAdded", added);
    layer.on("childRemoved", (node) => this.direct.delete(node));
  }

  reset(): void {
    for (let i = 0; i < this.count; i++) {
      const seer = this.seers[i]!;
      for (const node of seer.switches) node.renderable = true;
      seer.switches.length = seer.sorted.length = 0;
    }
    this.count = this.matches.length = 0;
    this.active = undefined;
    this.separate = true;
  }

  add(matrix: Readonly<Mat2d>, viewport: View2D["viewport"]): void {
    for (let i = 0; i < this.count; i++) {
      if (this.seers[i]!.same(matrix, viewport)) return;
    }
    const seer = (this.seers[this.count++] ??= new Seer());
    seer.set(matrix, viewport);
  }

  /** Record only the views that can see this sprite, with no limit on camera count. */
  include(
    index: number,
    x: number,
    y: number,
    radius: number,
    margin: number,
    canGroup: boolean,
  ): boolean {
    if (this.count === 0) return false;
    if (this.count === 1) return this.seers[0]!.intersects(x, y, radius, margin);
    const start = this.matches.length;
    this.offsets[index] = start;
    for (let i = 0; i < this.count; i++) {
      const seer = this.seers[i]!;
      if (seer.intersects(x, y, radius, margin)) this.matches.push(seer);
    }
    if (this.matches.length === start) return false;
    if (!canGroup || this.matches.length !== start + 1) this.separate = false;
    return true;
  }

  shared(index: number): void {
    this.offsets[index] = this.matches.length;
    for (let i = 0; i < this.count; i++) this.matches.push(this.seers[i]!);
    this.separate = false;
  }

  /** Disjoint sprites can switch entire retained groups, even with interleaved Y keys. */
  rank(layer: Layer, index: number, node: Container): void {
    const start = this.offsets[index]!;
    const end = index + 1 === layer.nodes.length ? this.matches.length : this.offsets[index + 1]!;
    for (let i = start; i < end; i++) {
      const seer = this.matches[i]!;
      seer.sorted.push(index);
      if (this.separate && !layer.mixed) {
        const group = (seer.group ??= layer.container.addChild(
          new Container({ sortableChildren: true, isRenderGroup: true }),
        ));
        if (!seer.switches.length) {
          this.direct.delete(group);
          seer.switches.push(group);
        }
        if (node.parent !== group) group.addChild(node);
      } else {
        if (node.renderable && end - start < this.count) seer.switches.push(node);
        if (
          node instanceof PlainSprite &&
          !(node.parent instanceof FadingGroup) &&
          node.parent !== layer.container
        ) {
          layer.container.addChild(node);
        }
      }
    }
  }

  private find(view: View2D): Seer | undefined {
    if (this.active?.same(view.matrix, view.viewport)) return this.active;
    for (let i = 0; i < this.count; i++) {
      const seer = this.seers[i]!;
      if (seer.same(view.matrix, view.viewport)) return seer;
    }
    return undefined;
  }

  select(view: View2D): void {
    if (this.count < 2) return;
    const next = this.find(view);
    if (!next || this.active === next) return;
    if (this.active) {
      for (const node of this.active.switches) node.renderable = false;
    } else {
      for (let i = 0; i < this.count; i++) {
        const seer = this.seers[i]!;
        if (seer !== next) for (const node of seer.switches) node.renderable = false;
      }
    }
    for (const node of next.switches) node.renderable = true;
    this.active = next;
  }

  order(sorted: number[], view?: View2D): readonly number[] {
    if (this.count < 2) return sorted;
    return (view ? this.find(view) : this.active)?.sorted ?? sorted;
  }
}

/**
 * Everything the syncs draw goes through here, so that all kinds of components share one draw order, one way to leave
 * out what is off screen, and parallax. The backend calls `begin` before the syncs and `finish` after them.
 */
export class DrawList {
  private readonly sequence = new SpriteSequence();
  drawn = 0;
  culled = 0;
  /** The y an entity stands at this frame, see `SortOrigin`. */
  readonly lineOf: (e: EntityId) => number;
  private readonly layers: readonly Layer[];
  private readonly groupOf: (e: EntityId) => EntityId;
  private readonly flashes;
  private readonly flashOf: (e: EntityId) => number;
  /** Whether there is any `Flash2D` this frame. */
  private flashing = false;
  /** Nodes that got a flash, to take it back at the end even from those out of view. */
  private readonly flashed = new Set<FlashingNode>();
  readonly squashed: SquashedPictures;
  private readonly shifted: Shifted[] = [];
  private shiftedCount = 0;
  private readonly shiftedView = new Seer();
  private readonly shift = { x: 0, y: 0 };
  private readonly screen = { x: 0, y: 0, width: 0, height: 0 };
  private places: Map<EntityId, Place[]> | undefined;
  /** The view that the places of `shifted` are right for. */
  private shiftedFor: View2D | undefined;
  private readonly rootAt: (root: EntityId, out: Vec2) => boolean;
  private readonly off: Vec2 = { x: 0, y: 0 };
  private readonly pixel = new Matrix();
  private readonly groupZ: (root: EntityId) => number | undefined;
  private readonly groupAlpha: (root: EntityId) => number;
  private render: RenderApi | undefined;
  private shifts: ParallaxShifts | undefined;
  private alpha = 1;
  private readonly slotOffset: number;

  /**
   * With `main`, this is the list for the entities of another World, `world`: they are drawn in the layers and the
   * order of `main`, between its entities. Their ids say nothing outside of their World, so tools
   * that ask for what an entity draws do not find them.
   */
  constructor(
    private readonly app: App,
    containers: readonly Container[],
    defs: RenderApi["layers"]["defs"],
    private readonly main?: DrawList,
    world: World = app.world,
  ) {
    this.slotOffset = main ? VISUAL_SLOTS : 0;
    this.layers =
      main?.layers ??
      defs.map((def, i) => ({
        container: containers[i] as Container,
        fading: new FadingGroups(containers[i] as Container),
        byY: def.sort === "y",
        onScreen: def.space === "screen",
        order: new DrawOrder(),
        nodes: [],
        owners: [],
        entities: [],
        presentation: [],
        mixed: false,
        parts: [],
        hidden: { nodes: [], owners: [] },
        views: new LayerViews(def.space === "world" ? containers[i] : undefined),
        sorted: [],
        indices(view?: View2D): readonly number[] {
          return this.views.order(this.sorted, view);
        },
        fullResolution: def.fullResolution === true,
        step: 0,
      }));
    this.groupOf = createGroupOf(world);
    this.flashes = world.query(Read(Flash2D));
    this.flashOf = createFlashOf(world);
    this.squashed = new SquashedPictures(world);
    const z = world.field(SortGroup, "zIndex");
    this.groupZ = (root) => (z.has(root) ? z.get(root) : undefined);
    const opacity = world.field(SortGroup, "alpha");
    this.groupAlpha = (root) => (opacity.has(root) ? opacity.get(root) : 1);
    const offset = world.field(SortOrigin, "offsetY");
    const [y, scale] = [world.field(GlobalTransform2D, "ty"), world.field(GlobalTransform2D, "d")];
    const drawn = new DrawnTransforms(world);
    const at = v2.vec2();
    this.rootAt = (root, out) => drawn.positionAt(out, root, this.alpha);
    this.lineOf = (root) => {
      if (!drawn.positionAt(at, root, this.alpha)) {
        if (!y.has(root)) return 0;
        at.y = y.get(root);
      }
      return offset.has(root) ? at.y + offset.get(root) * scale.get(root) : at.y;
    };
  }

  begin(alpha: number, writes?: readonly TargetView[]): void {
    const { app } = this;
    this.alpha = alpha;
    this.squashed.begin(alpha);
    this.flashing = this.flashes.count() > 0;
    if (this.flashed.size > 0) this.endFlashes();
    this.drawn = 0;
    this.culled = 0;
    // Not in the constructor: the backend makes this before either exists.
    this.render ??= app.get(Render);
    // The layers are those of `main`, which has begun them. Nothing shifts entities of this World.
    if (this.main) return;
    this.shifts ??= app.world.getResource(ParallaxFrame);
    for (const { node } of this.shifted) node.renderable = true;
    this.shiftedCount = 0;
    this.places = undefined;
    this.shiftedFor = undefined;
    const { size, views, targetViews, screenLayerTransform } = this.render;
    this.screen.width = size.width;
    this.screen.height = size.height;
    for (const layer of this.layers) {
      layer.order.clear();
      layer.nodes.length = layer.owners.length = layer.sorted.length = 0;
      layer.hidden.nodes.length = layer.hidden.owners.length = 0;
      layer.entities.length = 0;
      layer.presentation.length = 0;
      layer.mixed = false;
      layer.parts.length = 0;
      layer.views.reset();
      layer.step = 0;
      if (layer.onScreen) layer.views.add(screenLayerTransform ?? CANVAS, this.screen);
    }
    for (const view of views) {
      if (view.kind === "2d") this.addView(view, size.pixelRatio);
    }
    for (const { view } of writes ?? targetViews) {
      if (view.kind === "2d") this.addView(view, 1);
    }
  }

  private addView(view: View2D, pixelRatio: number): void {
    const step = shownPixelSize(view, pixelRatio);
    for (let i = 0; i < this.layers.length; i++) {
      const layer = this.layers[i]!;
      if (layer.onScreen || !showsLayer(view, i)) continue;
      if (!layer.fullResolution) {
        if (!layer.views.count) layer.step = step;
        else if (layer.step !== step) layer.step = 0;
      }
      layer.views.add(view.matrix, view.viewport);
    }
  }

  /** Returns whether `entity` is permitted to render or illuminate under the active visibility filter. */
  isEntityVisible(entity: EntityId, presentation = !!this.main): boolean {
    if (!this.render?.isEntityVisible) return true;
    return this.render.isEntityVisible(entity, presentation ? "presentation" : undefined);
  }

  /**
   * Draws `node` this frame. Returns false if nobody can see it: it is hidden then, and its looks need no update.
   * `at` is where it is, with flips and without `Squash2D`. `reach` is how far the picture gets from its own origin, in its own units;
   * `Infinity` for what decides by itself whether it is in view. `line` is the y it stands at where that is not the
   * entity's, like a row of tiles. `owner` is the entity it is a picture of, if `e` only says where and how.
   */
  show(
    node: Container,
    e: EntityId,
    index: number,
    zIndex: number,
    at: Readonly<Mat2d>,
    part: number,
    reach = Infinity,
    line?: number,
    owner = e,
  ): boolean {
    const m = this.squashed.any && staysWithEntity(part) ? this.squashed.of(e, at) : at;
    const endless = part === Part.Sprite && reach === Infinity;
    const known = part < 0 || endless || this.main ? NULL_ENTITY : owner;
    const layer = this.layerAt(index, e);
    if (!this.isEntityVisible(owner) || (e !== owner && !this.isEntityVisible(e))) {
      hide(layer, node, m, known);
      return false;
    }
    const root = this.groupOf(e);
    const opacity = this.groupAlpha(root);
    if (opacity <= 0) {
      hide(layer, node, m, known);
      return false;
    }
    const moves = this.moves(layer, e);
    const step = staysWithEntity(part) ? layer.step : 0;
    let placed = m;
    if (step > 0 && !moves) {
      const { x, y } = this.toPixel(root, 0, 0, step);
      placed = this.pixel.set(m.a, m.b, m.c, m.d, m.tx + x, m.ty + y);
    }
    const partition =
      layer.views.count > 1 &&
      node instanceof PlainSprite &&
      opacity === 1 &&
      !moves &&
      reach < Infinity;
    let radius = Infinity;
    if (reach < Infinity) {
      // The dot product also bounds shear from rotated children of unevenly scaled parents.
      const { a, b, c, d } = m;
      radius = reach * Math.sqrt(Math.max(a * a + b * b, c * c + d * d) + Math.abs(a * c + b * d));
    }
    if (!moves && reach < Infinity) {
      const margin = node.visible && node.zIndex > 0 ? LEAVE : ENTER;
      if (
        !layer.views.include(layer.nodes.length, placed.tx, placed.ty, radius, margin, partition)
      ) {
        hide(layer, node, placed, known);
        this.culled++;
        return false;
      }
    } else if (layer.views.count > 1) {
      layer.views.shared(layer.nodes.length);
    }
    // Groups of the two Worlds with the same id are two groups.
    const group = this.main ? (-root as EntityId) : root;
    const parent = opacity < 1 ? layer.fading.of(group, opacity) : layer.container;
    this.drawn++;
    if (!node.visible) node.visible = true;
    if (node.parent !== parent && (!partition || node.parent instanceof FadingGroup)) {
      parent.addChild(node);
      node.zIndex = 0;
    }
    place(node, placed);
    if (this.flashing) this.flash(node, e, part);
    if (moves) {
      const shifted = this.shifted[this.shiftedCount++];
      if (!shifted) this.shifted.push({ entity: e, node, x: m.tx, y: m.ty, root, step, radius });
      else {
        shifted.entity = e;
        shifted.node = node;
        shifted.x = m.tx;
        shifted.y = m.ty;
        shifted.root = root;
        shifted.step = step;
        shifted.radius = radius;
      }
    }
    const z = this.groupZ(root);
    // Slots of the other World are counted on from those of the game: two entities with the same id are two in
    // the order as well, each with its parts together.
    const slot = entitySlot(e) + this.slotOffset;
    layer.order.add(
      z ?? zIndex,
      layer.byY ? ((z === undefined ? line : undefined) ?? this.lineOf(root)) : 0,
      entitySlot(root) + this.slotOffset,
      part < 0 ? -Infinity : z === undefined ? 0 : zIndex,
      slot,
      part,
      node.zIndex,
    );
    layer.nodes.push(node);
    layer.owners.push(known);
    layer.entities.push(owner);
    layer.presentation.push(!!this.main);
    layer.parts.push(part);
    return true;
  }

  /**
   * Hides `node` if no view shows any of a circle in the world, and returns whether it did. `show` does it for pictures
   * around their own origin. A circle does not change when the picture turns. `at` is where the node would be.
   */
  leaveOut(
    node: Container,
    e: EntityId,
    index: number,
    at: Readonly<Mat2d>,
    x: number,
    y: number,
    radius: number,
    owner = e,
  ): boolean {
    const layer = this.layerAt(index, e);
    if (this.main) owner = NULL_ENTITY;
    // Where it is seen differs from view to view.
    if (this.moves(layer, e)) return false;
    const margin = node.visible && node.zIndex > 0 ? LEAVE : ENTER;
    for (let i = 0; i < layer.views.count; i++) {
      if (layer.views.seers[i]!.intersects(x, y, radius, margin)) return false;
    }
    hide(layer, node, at, owner);
    this.culled++;
    return true;
  }

  /** A material or a previously joined sprite needs its neighbours checked after sorting. */
  mixSprites(layer: number): void {
    this.layers[layer]!.mixed = true;
  }

  /** Every sync has shown its nodes: puts them in order. Nodes that keep their place cost Pixi nothing. */
  finish(): void {
    this.shifted.length = this.shiftedCount;
    for (const layer of this.layers) {
      const { order, nodes, fading, mixed, views, sorted } = layer;
      order.sort((i, rank) => {
        const node = nodes[i] as Container;
        sorted.push(i);
        if (views.count > 1) views.rank(layer, i, node);
        if (views.direct.size) views.direct.delete(node);
        node.zIndex = rank;
        fading.ranked(node, rank);
        if (mixed) this.sequence.visit(node);
      });
      if (mixed) this.sequence.visit(undefined);
      fading.endFrame();
    }
  }

  /** See `RenderApi`. */
  drawnParts(): DrawnPart[] {
    this.showMainView();
    return this.layers.flatMap((layer, index) =>
      layer.sorted.flatMap((i) => this.partAt(layer, i, index)),
    );
  }

  visitDrawnSprites(visit: (sprite: DrawnSprite) => boolean) {
    this.showMainView();
    for (const [layer, entry] of this.layers.entries()) {
      for (const [i, node] of entry.nodes.entries()) {
        if (
          entry.parts[i] !== Part.Sprite ||
          !(
            node instanceof PlainSprite ||
            node instanceof ShadedSprite ||
            node instanceof ColorMesh
          ) ||
          !node.textureHandle
        )
          continue;
        const { a, b, c, d, tx, ty } = node.localTransform;
        const { orig, trim } = node.texture;
        // Large material uniforms use a mesh with the same logical sprite bounds.
        let anchor: [number, number];
        if (node instanceof ColorMesh) {
          const bounds = boundsOf(node);
          if (!bounds) continue;
          anchor = [-bounds.x, -bounds.y];
        } else anchor = [node.anchor.x * orig.width, node.anchor.y * orig.height];
        if (
          !visit({
            entity: entry.entities[i]!,
            world: entry.presentation[i] ? "presentation" : "game",
            layer,
            matrix: { a, b, c, d, tx, ty },
            texture: node.textureHandle,
            anchor,
            ...(trim && { trim: [trim.x, trim.y, trim.width, trim.height] as const }),
          })
        )
          return;
      }
    }
  }

  drawnPartsOf(entity: EntityId): DrawnPart[] {
    this.showMainView();
    this.places ??= this.placesByOwner();
    const places = this.places.get(entity) ?? [];
    return places.flatMap(({ from, i, layer }) => this.partAt(from, i, layer));
  }

  /** Indices follow the original sort, restricted to the current projection. */
  drawnIn(index: number): Pick<Layer, "nodes" | "indices" | "entities" | "parts" | "presentation"> {
    return this.layers[index]!;
  }

  /** Direct sync subtrees also need feedback protection when writing a target. */
  directIn(index: number): ReadonlySet<Container> {
    return this.layers[index]!.views.direct;
  }

  /** Moves what has a `Parallax`, because every camera sees it somewhere else. */
  beforeView(view: View2D): void {
    this.shiftedFor = view;
    for (let i = 0; i < this.layers.length; i++) {
      if (showsLayer(view, i)) this.layers[i]!.views.select(view);
    }
    const { shift, shifts } = this;
    shifts?.show(view);
    if (!this.shifted.length) return;
    this.shiftedView.set(view.matrix, view.viewport);
    for (const { entity, node, x, y, root, step, radius } of this.shifted) {
      if (!shifts?.of(entity, shift)) continue;
      const off = this.toPixel(root, shift.x, shift.y, step);
      const m = this.pixel.copyFrom(node.localTransform);
      m.tx = x + shift.x + off.x;
      m.ty = y + shift.y + off.y;
      place(node, m);
      node.renderable =
        radius === Infinity || this.shiftedView.intersects(m.tx, m.ty, radius, LEAVE);
    }
  }

  /** The views as `entity` is seen from them: with its shift in their matrix. */
  seenBy(entity: EntityId, views: readonly View2D[]): readonly View2D[] {
    const { shift, shifts } = this;
    if (!shifts?.moves(entity)) return views;
    return views.map((view) => {
      shifts.show(view);
      shifts.of(entity, shift);
      const { a, b, c, d, tx, ty } = view.matrix;
      const moved = { x: a * shift.x + c * shift.y, y: b * shift.x + d * shift.y };
      return { ...view, matrix: { a, b, c, d, tx: tx + moved.x, ty: ty + moved.y } };
    });
  }

  private placesByOwner(): Map<EntityId, Place[]> {
    const places = new Map<EntityId, Place[]>();
    this.layers.forEach((shown, layer) => {
      for (const from of [shown, shown.hidden]) {
        from.owners.forEach((owner, i) => {
          const known = places.get(owner);
          if (known) known.push({ from, i, layer });
          else places.set(owner, [{ from, i, layer }]);
        });
      }
    });
    return places;
  }

  /**
   * What moves `root`, shifted like this, to a whole pixel. All parts of a group move by it, so that they stay together,
   * and what a camera with `pixelSnap` follows goes to the next pixel when the camera does.
   */
  private toPixel(root: EntityId, shiftX: number, shiftY: number, step: number): Readonly<Vec2> {
    const { off } = this;
    if (step === 0 || !this.rootAt(root, off)) return v2.set(off, 0, 0);
    const x = off.x + shiftX;
    const y = off.y + shiftY;
    return v2.set(off, Math.round(x / step) * step - x, Math.round(y / step) * step - y);
  }

  private showMainView(): void {
    const view = this.render?.views.find((v) => v.kind === "2d");
    if (!view || this.shiftedFor === view) return;
    this.beforeView(view);
  }

  private partAt({ nodes, owners }: Nodes, i: number, layer: number): DrawnPart[] {
    const [node, entity] = [nodes[i] as Container, owners[i] as EntityId];
    // It can be gone since the last frame.
    const bounds = this.app.world.isAlive(entity) ? boundsOf(node) : undefined;
    if (!bounds) return [];
    const { a, b, c, d, tx, ty } = node.localTransform;
    const hit =
      node instanceof ColorMesh
        ? { hit: (x: number, y: number, reach = 0) => isOnTriangles(node.geometry, x, y, reach) }
        : {};
    return [{ entity, layer, matrix: { a, b, c, d, tx, ty }, bounds, ...hit }];
  }

  private flash(node: Container, e: EntityId, part: number): void {
    // An outline has a colour of its own.
    if (part === Part.Outline || !staysWithEntity(part) || !canFlash(node)) return;
    const flash = this.flashOf(e);
    setFlash(node, swapBytes(flash));
    if (flash === 0) this.flashed.delete(node);
    else this.flashed.add(node);
  }

  /** While anything flashes, `flash` ends those that are shown. */
  private endFlashes(): void {
    for (const node of this.flashed) {
      if (this.flashing && !node.destroyed) continue;
      if (!node.destroyed) setFlash(node, 0);
      this.flashed.delete(node);
    }
  }

  private moves({ onScreen }: Layer, e: EntityId): boolean {
    return !onScreen && this.shifts?.moves(e) === true;
  }

  private layerAt(index: number, e: EntityId): Layer {
    const layer = this.layers[index];
    if (!layer) {
      throw new Error(
        `[render-pixi] entity ${e}: its layer is ${index}, but there are ${this.layers.length} layers`,
      );
    }
    return layer;
  }
}
