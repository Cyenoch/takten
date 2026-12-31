import { Read, entitySlot, NULL_ENTITY, type EntityId, type World } from "@takten/ecs";
import type { App } from "@takten/core";
import { mat2d, v2, type Mat2d, type Vec2 } from "@takten/math";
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
import type { Container } from "pixi.js";

import { canFlash, ColorMesh, setFlash, swapBytes, type FlashingNode } from "./batchNodes";
import { boundsOf, isOnTriangles } from "./bounds";
import { FadingGroups } from "./groupFade";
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
  readonly entity: EntityId;
  readonly node: Container;
  readonly x: number;
  readonly y: number;
  readonly root: EntityId;
  /** 0: does not go from pixel to pixel. */
  readonly step: number;
}

interface Nodes {
  readonly nodes: Container[];
  /** The entities they are pictures of; `NULL_ENTITY` for what tools do not know, like outlines. */
  readonly owners: EntityId[];
}

export interface DrawnNode {
  readonly presentation: boolean;
  readonly node: Container;
  readonly owner: EntityId;
  readonly part: number;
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
  /** Everything that shows the layer this frame. */
  seenBy: readonly Seer[];
  readonly fullResolution: boolean;
  /** The `pixelSize` of everything that shows it, or 0. */
  step: number;
}

/** A view in the form that asking "is it in there" needs, or the canvas for screen layers. */
interface Seer {
  readonly matrix: Readonly<Mat2d>;
  readonly viewport: View2D["viewport"];
  readonly scale: number;
  readonly pixelSize: number;
}

const CANVAS: Readonly<Mat2d> = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };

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
  private readonly shift = { x: 0, y: 0 };
  private places: Map<EntityId, Place[]> | undefined;
  /** The view that the places of `shifted` are right for. */
  private shiftedFor: View2D | undefined;
  private readonly rootAt: (root: EntityId, out: Vec2) => boolean;
  private readonly off: Vec2 = { x: 0, y: 0 };
  private readonly pixel = mat2d.identity();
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
        seenBy: [],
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

  begin(alpha: number): void {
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
    this.shifted.length = 0;
    this.places = undefined;
    this.shiftedFor = undefined;
    const { size, views, targetViews } = this.render;
    const seen = (pixelRatio: number) => (view: View2D) => ({
      view,
      seer: {
        ...view,
        scale: Math.hypot(view.matrix.a, view.matrix.b),
        pixelSize: shownPixelSize(view, pixelRatio),
      },
    });
    const seers = [
      ...views.filter((v) => v.kind === "2d").map(seen(size.pixelRatio)),
      ...targetViews
        .map(({ view }) => view)
        .filter((v) => v.kind === "2d")
        .map(seen(1)),
    ];
    const { width, height } = size;
    const screenMatrix = this.render.screenLayerTransform ?? CANVAS;
    const canvas = [
      {
        matrix: screenMatrix,
        viewport: { x: 0, y: 0, width, height },
        scale: Math.hypot(screenMatrix.a, screenMatrix.b),
        pixelSize: 0,
      },
    ];
    this.layers.forEach((layer, i) => {
      layer.order.clear();
      for (const { nodes, owners } of [layer, layer.hidden]) nodes.length = owners.length = 0;
      layer.entities.length = 0;
      layer.presentation.length = 0;
      layer.mixed = false;
      layer.parts.length = 0;
      layer.seenBy = layer.onScreen
        ? canvas
        : seers.filter(({ view }) => showsLayer(view, i)).map(({ seer }) => seer);
      const size = layer.fullResolution ? 0 : (layer.seenBy[0]?.pixelSize ?? 0);
      layer.step = layer.seenBy.every(({ pixelSize }) => pixelSize === size) ? size : 0;
    });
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
    if (reach < Infinity) {
      const scale = Math.sqrt(Math.max(m.a * m.a + m.b * m.b, m.c * m.c + m.d * m.d));
      if (this.leaveOut(node, e, index, m, m.tx, m.ty, reach * scale, known)) return false;
    }
    const root = this.groupOf(e);
    const opacity = this.groupAlpha(root);
    if (opacity <= 0) {
      hide(layer, node, m, known);
      return false;
    }
    const moves = this.moves(layer, e);
    // Groups of the two Worlds with the same id are two groups.
    const group = this.main ? (-root as EntityId) : root;
    const parent = opacity < 1 ? layer.fading.of(group, opacity) : layer.container;
    this.drawn++;
    if (!node.visible) node.visible = true;
    if (node.parent !== parent) {
      parent.addChild(node);
      node.zIndex = 0;
    }
    const step = staysWithEntity(part) ? layer.step : 0;
    if (step > 0) {
      const { a, b, c, d, tx, ty } = m;
      const { x, y } = this.toPixel(root, 0, 0, step);
      place(node, Object.assign(this.pixel, { a, b, c, d, tx: tx + x, ty: ty + y }));
    } else place(node, m);
    if (this.flashing) this.flash(node, e, part);
    if (moves) this.shifted.push({ entity: e, node, x: m.tx, y: m.ty, root, step });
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
    for (const { matrix: v, viewport, scale } of layer.seenBy) {
      const left = v.a * x + v.c * y + v.tx - viewport.x;
      const top = v.b * x + v.d * y + v.ty - viewport.y;
      const r = radius * scale + margin;
      if (left > -r && top > -r && left < viewport.width + r && top < viewport.height + r) {
        return false;
      }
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
    for (const { order, nodes, fading, mixed } of this.layers) {
      order.sort((i, rank) => {
        const node = nodes[i] as Container;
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
    const parts = this.layers.map((layer, index) => {
      const order = layer.nodes.map((node, i) => ({ node, i }));
      order.sort((a, b) => a.node.zIndex - b.node.zIndex);
      return order.flatMap(({ i }) => this.partAt(layer, i, index));
    });
    const on = (screen: boolean) => parts.filter((_, i) => this.layers[i]?.onScreen === screen);
    return [...on(false), ...on(true)].flat();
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

  /** Whether a layer draws a node like this in this frame. */
  draws(index: number, test: (node: Container) => boolean): boolean {
    return this.layers[index]?.nodes.some(test) === true;
  }

  /** Whether any node drawn in `index` this frame matches `test` without allocating. */
  anyDrawn(
    index: number,
    test: (node: Container, owner: EntityId, part: number, presentation: boolean) => boolean,
  ): boolean {
    const layer = this.layers[index];
    if (!layer) return false;
    const { nodes, entities, parts, presentation } = layer;
    for (let i = 0; i < nodes.length; i++) {
      if (
        test(nodes[i] as Container, entities[i] as EntityId, parts[i] as number, presentation[i]!)
      )
        return true;
    }
    return false;
  }

  /** What a layer draws this frame, from back to front. For passes that draw it again. */
  drawnIn(index: number): readonly DrawnNode[] {
    const { nodes, entities, parts, presentation } = this.layers[index] as Layer;
    const drawn = nodes.map((node, i) => ({
      node,
      owner: entities[i] as EntityId,
      presentation: presentation[i]!,
      part: parts[i] as number,
    }));
    return drawn.sort((a, b) => a.node.zIndex - b.node.zIndex);
  }

  /** Moves what has a `Parallax`, because every camera sees it somewhere else. */
  beforeView(view: View2D): void {
    this.shiftedFor = view;
    const { shift, shifts } = this;
    shifts?.show(view);
    for (const { entity, node, x, y, root, step } of this.shifted) {
      if (!shifts?.of(entity, shift)) continue;
      const { a, b, c, d } = node.localTransform;
      const off = this.toPixel(root, shift.x, shift.y, step);
      place(node, { a, b, c, d, tx: x + shift.x + off.x, ty: y + shift.y + off.y });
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
