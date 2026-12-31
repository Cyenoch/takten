import type { EntityId } from "@takten/ecs";
import type { App } from "@takten/core";
import { mat2d, rectContains, type Mat2d, type Rect, type Vec2 } from "@takten/math";
import { Render, showsLayer, type DrawnPart, type View2D } from "@takten/render";
import type { ResolvedDocument } from "@takten/scene";
import { GlobalTransform2D } from "@takten/transform";

import type { IconSource } from "../../ui";
import type { EntityIcon } from "../entityIcon";
import { isViewportEditable, isViewportVisible, outermost } from "../tree";
import type { Box } from "./align";
import type { EntityBounds, EntityOutline, Outline, ShownWorld } from "./types";

/** Pixels around the position of something that is not drawn in which a click still means it. */
export const ICON_REACH = 11;
/** Pixels from the edge of a shape in which a click still means it. */
const REACH = 4;
/** Pixels between the corner of a camera's frame and the middle of its marker. */
const FRAME_INSET = 14;
/** How often to look for entities that show nothing, in milliseconds. */
const LOOK_EVERY = 200;

const cornersOf = ({ x, y, width, height }: Rect, matrix: Readonly<Mat2d>): Vec2[] =>
  [
    [x, y],
    [x + width, y],
    [x + width, y + height],
    [x, y + height],
  ].map(([px = 0, py = 0]) => mat2d.transformPoint({ x: 0, y: 0 }, matrix, px, py));

const pointsOf = ({ points }: Outline): Vec2[] =>
  Array.from({ length: points.length / 2 }, (_, i) => ({
    x: points[2 * i] as number,
    y: points[2 * i + 1] as number,
  }));

export function distanceTo(outline: Outline, x: number, y: number): number {
  const points = pointsOf(outline);
  const [first] = points;
  if (outline.closed && first) points.push(first);
  let least = Infinity;
  for (let i = 1; i < points.length; i++) {
    const [a, b] = [points[i - 1] as Vec2, points[i] as Vec2];
    const [dx, dy] = [b.x - a.x, b.y - a.y];
    const length = dx * dx + dy * dy;
    const t = length === 0 ? 0 : ((x - a.x) * dx + (y - a.y) * dy) / length;
    const along = Math.min(1, Math.max(0, t));
    least = Math.min(least, Math.hypot(a.x + along * dx - x, a.y + along * dy - y));
  }
  return least;
}

const inverseOf = (m: Readonly<Mat2d>): Mat2d | null =>
  m.a * m.d - m.b * m.c === 0 ? null : mat2d.invert(mat2d.identity(), m);

export function around(points: readonly Vec2[]): Rect {
  const x = Math.min(...points.map((p) => p.x));
  const y = Math.min(...points.map((p) => p.y));
  return {
    x,
    y,
    width: Math.max(...points.map((p) => p.x)) - x,
    height: Math.max(...points.map((p) => p.y)) - y,
  };
}

const grown = ({ x, y, width, height }: Rect, by: number): Rect => ({
  x: x - by,
  y: y - by,
  width: width + 2 * by,
  height: height + 2 * by,
});

/** Nothing of it can be seen, e.g. of an effect that an animation fades in. */
const isClear = ({ entities }: ResolvedDocument, id: string): boolean =>
  Object.values(entities.get(id)?.components ?? {}).some(({ alpha }) => alpha === 0);

/** Marks entities that nothing else shows. */
export interface Marker extends Vec2 {
  /** Several if they would lie on top of each other. */
  readonly ids: readonly string[];
  /** Of the first one. */
  readonly icon: IconSource;
}

/** Markers that lie closer together on the screen than this many pixels become one. */
const TOGETHER = 20;

/** Every marker joins the first one that is close enough. */
export function joinMarkers(markers: readonly Marker[], pixel: number): Marker[] {
  const reach = TOGETHER * pixel;
  const cells = new Map<string, Marker[]>();
  const joined: Marker[] = [];
  const close: Marker[][] = [];
  for (const marker of markers) {
    const [cx, cy] = [Math.floor(marker.x / reach), Math.floor(marker.y / reach)];
    close.length = 0;
    for (let x = cx - 1; x <= cx + 1; x++) {
      for (let y = cy - 1; y <= cy + 1; y++) close.push(cells.get(`${x},${y}`) ?? []);
    }
    const other = close
      .flat()
      .find(({ x, y }) => Math.hypot(x - marker.x, y - marker.y) < reach) as
      (Marker & { ids: string[] }) | undefined;
    if (other) {
      other.ids.push(...marker.ids);
      continue;
    }
    const first = { ...marker, ids: [...marker.ids] };
    joined.push(first);
    const key = `${cx},${cy}`;
    cells.set(key, [...(cells.get(key) ?? []), first]);
  }
  return joined;
}

/** Where the entities of a world on the screen are and how large: what render drew, and what plugins know on top. */
export class EntityShapes {
  /** What was in view without anything that shows it the last time, and the time before. */
  private empty: readonly [ReadonlySet<string>, ReadonlySet<string>] = [new Set(), new Set()];
  private lookedAt = 0;

  constructor(
    private readonly view: ShownWorld,
    private readonly app: App,
    private readonly instance: () => { readonly entities: ReadonlyMap<string, EntityId> } | null,
    /** The same entities with their components. */
    private readonly document: () => ResolvedDocument | null,
    private readonly known: () => {
      readonly bounds: readonly EntityBounds[];
      readonly outlines: readonly EntityOutline[];
      readonly icons: readonly EntityIcon[];
    },
    private readonly mode: "edit" | "play" = "edit",
    private readonly canvasView?: View2D,
  ) {}

  /** A paused inset can have a different scale or a spatial primary camera. */
  forView(camera: View2D): EntityShapes {
    if (camera === this.render.views[0]) return this;
    const { editor, app, selection } = this.view;
    const pixel = 1 / Math.hypot(camera.matrix.a, camera.matrix.b);
    return new EntityShapes(
      { editor, app, selection, pixel },
      app,
      this.instance,
      this.document,
      this.known,
      this.mode,
      camera,
    );
  }

  /** Layer-to-viewport projection of the entity without inverting its own pose. */
  projection(id: string, drawnLike = id): Readonly<Mat2d> {
    const like = this.entity(drawnLike);
    const [part] = like === undefined ? [] : this.render.drawnPartsOf(like);
    const identity = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
    return part ? this.toWorld(part.layer, identity) : identity;
  }

  /** Local to world. An entity on a screen layer is where the edit view shows it. */
  matrix(id: string, drawnLike = id): Mat2d | null {
    const { world } = this.app;
    const entity = this.entity(id);
    if (entity === undefined || !world.has(entity, GlobalTransform2D)) return null;
    const { a, b, c, d, tx, ty } = world.get(entity, GlobalTransform2D);
    const matrix = { a, b, c, d, tx, ty };
    const like = this.entity(drawnLike);
    const [part] = like === undefined ? [] : this.render.drawnPartsOf(like);
    return part ? this.toWorld(part.layer, matrix) : matrix;
  }

  /** The corners of everything the entity shows, turned with it; null if it shows nothing. */
  corners(id: string): readonly Vec2[] | null {
    const entity = this.entity(id);
    const matrix = this.matrix(id);
    const inverse = matrix && inverseOf(matrix);
    if (entity === undefined || !matrix || !inverse) return null;
    const own = this.boundsOf(entity)?.rect?.(this.view, entity);
    if (own) return cornersOf(own, matrix);
    const points = this.render
      .drawnPartsOf(entity)
      .flatMap((part) => cornersOf(part.bounds, this.toWorld(part.layer, part.matrix)))
      .map((p) => mat2d.transformPoint(p, inverse, p.x, p.y));
    return points.length === 0 ? null : cornersOf(around(points), matrix);
  }

  /** The corners around the entity, or around everything below it if it shows nothing itself, like a figure's root. */
  frame(id: string): readonly Vec2[] | null {
    if (!this.isVisible(id)) return null;
    const corners = this.corners(id);
    const document = this.document();
    if (corners || !document) return corners;
    const points = [...this.drawnIds()].flatMap((below) => {
      if (!this.isVisible(below)) return [];
      let at: string | null = below;
      while (at !== null && at !== id) at = document.entities.get(at)?.parent ?? null;
      return at === null || isClear(document, below) ? [] : (this.corners(below) ?? []);
    });
    return points.length === 0 ? null : cornersOf(around(points), mat2d.identity());
  }

  outlines(id: string, kind?: EntityOutline["kind"]): readonly Outline[] {
    if (!this.isVisible(id)) return [];
    const entity = this.entity(id);
    if (entity === undefined || !this.app.world.has(entity, GlobalTransform2D)) return [];
    return this.outlinesOf(entity)
      .filter((def) => def.kind === kind)
      .flatMap((def) => def.outlines(this.view, entity));
  }

  /** Whether a point is on a line that is drawn for the entity. */
  isOnOutline(id: string, x: number, y: number): boolean {
    const reach = 2 * REACH * this.view.pixel;
    const lines = [...this.outlines(id), ...this.outlines(id, "collision")];
    const corners = this.frame(id);
    if (corners) lines.push({ points: corners.flatMap((p) => [p.x, p.y]), closed: true });
    return lines.some((line) => distanceTo(line, x, y) < reach);
  }

  /** What to look at to see the entity; empty for one on a pinned screen layer, which moves along with the view. */
  extent(id: string): readonly Vec2[] {
    const entity = this.entity(id);
    const [part] = entity === undefined ? [] : this.render.drawnPartsOf(entity);
    if (part && this.isOnScreen(part.layer) && !this.render.screenLayerTransform) return [];
    const frame = this.frame(id);
    if (frame) return frame;
    const points = [...this.outlines(id), ...this.outlines(id, "collision")].flatMap(pointsOf);
    const matrix = this.matrix(id);
    return points.length > 0 || !matrix ? points : [{ x: matrix.tx, y: matrix.ty }];
  }

  /** The marker at a point of the world. */
  markerAt(x: number, y: number): Marker | null {
    const distance = (marker: Marker) => Math.hypot(marker.x - x, marker.y - y) / this.view.pixel;
    const [nearest] = this.markers()
      .map((marker) => ({
        ...marker,
        ids: marker.ids.filter((id) => this.isEligible(id)),
      }))
      .filter((marker) => marker.ids.length > 0 && distance(marker) <= ICON_REACH)
      .sort((p, q) => distance(p) - distance(q));
    return nearest ?? null;
  }

  /** The entities at a point of the world, the frontmost first; none at a marker that stands for several. */
  pickAll(x: number, y: number): readonly string[] {
    // Markers are drawn over everything else.
    const marker = this.markerAt(x, y);
    if (marker && marker.ids.length > 1) return [];
    const ids = new Map([...(this.instance()?.entities ?? [])].map(([id, entity]) => [entity, id]));
    const camera = this.canvasView ?? this.render.views[0];
    const below = this.render
      .drawnParts()
      .filter((part) => {
        if (
          camera?.kind === "2d" &&
          !this.isOnScreen(part.layer) &&
          !showsLayer(camera, part.layer)
        )
          return false;
        const id = ids.get(part.entity);
        return id !== undefined && this.isEligible(id) && this.isOn(part, x, y);
      })
      .map((part) => ids.get(part.entity) as string);
    return [...new Set([...(marker?.ids ?? []), ...below.reverse()])];
  }

  /** Number of the layer of what is drawn in front at a point of the world; null if nothing is there. */
  frontLayerAt(x: number, y: number): number | null {
    const ids = new Map([...(this.instance()?.entities ?? [])].map(([id, entity]) => [entity, id]));
    const part = this.render.drawnParts().findLast((drawn) => {
      const id = ids.get(drawn.entity);
      return (
        (id === undefined || this.isEligible(id)) &&
        !this.isOnScreen(drawn.layer) &&
        this.isOn(drawn, x, y)
      );
    });
    return part?.layer ?? null;
  }

  /** Where an entity is, with everything below it; null if it is nowhere. */
  box(id: string): Box | null {
    const matrix = this.matrix(id);
    if (!matrix) return null;
    const origin = { x: matrix.tx, y: matrix.ty };
    const points = this.frame(id) ?? this.solid(id);
    return {
      origin,
      rect: points.length > 0 ? around(points) : { ...origin, width: 0, height: 0 },
    };
  }

  /** What others bump into. */
  private solid(id: string): readonly Vec2[] {
    return this.outlines(id, "collision").flatMap(pointsOf);
  }

  /** Of everything in view but these and what belongs to them. A prefab instance counts as one. */
  boxesBeside(ids: readonly string[]): readonly Box[] {
    const document = this.document();
    if (!document) return [];
    const moving = new Set(ids.map((id) => outermost(document, id)));
    const parts = new Map<string, Vec2[]>();
    for (const id of this.instance()?.entities.keys() ?? []) {
      if (!this.isVisible(id)) continue;
      const whole = outermost(document, id);
      let at: string | null = whole;
      while (at !== null && !moving.has(at)) at = document.entities.get(at)?.parent ?? null;
      if (at !== null || this.isBackground(id) || isClear(document, id)) continue;
      const corners = this.corners(id);
      if (corners || id === whole)
        parts.set(whole, [...(parts.get(whole) ?? []), ...(corners ?? [])]);
    }
    const inView = this.inView();
    return [...parts].flatMap(([id, shown]) => {
      const matrix = this.matrix(id);
      if (!matrix) return [];
      const origin = { x: matrix.tx, y: matrix.ty };
      const points = shown.length > 0 ? shown : this.solid(id);
      const rect = points.length > 0 ? around(points) : { ...origin, width: 0, height: 0 };
      const isSeen =
        rect.x <= inView.x + inView.width &&
        rect.x + rect.width >= inView.x &&
        rect.y <= inView.y + inView.height &&
        rect.y + rect.height >= inView.y;
      return isSeen ? [{ origin, rect }] : [];
    });
  }

  isBackground(id: string): boolean {
    const entity = this.entity(id);
    return entity !== undefined && this.boundsOf(entity)?.background === true;
  }

  /** Every entity that lies completely inside, or whose position does if it shows nothing. */
  within(area: Rect): string[] {
    return [...(this.instance()?.entities.keys() ?? [])].filter((id) => {
      if (!this.isEligible(id)) return false;
      const matrix = this.matrix(id);
      if (!matrix) return false;
      const points = this.corners(id) ?? [{ x: matrix.tx, y: matrix.ty }];
      return points.every((p) => rectContains(area, p.x, p.y));
    });
  }

  /**
   * For the entities in view of which nothing is drawn, and nothing of what is below them. Twice in a row, because what has
   * just come into view has not been drawn before.
   */
  markers(): Marker[] {
    const [now, before] = this.empty;
    const alone = this.view.selection.filter(
      (id) => this.isVisible(id) && !now.has(id) && !this.isDrawn(id) && this.frame(id) === null,
    );
    const each = [
      ...[...now].filter((id) => before.has(id) && this.isVisible(id)),
      ...alone,
    ].flatMap((id) => {
      const place = this.markerPlace(id);
      return place ? [{ ids: [id], ...place, icon: this.iconOf(id) }] : [];
    });
    return joinMarkers(each, this.view.pixel);
  }

  /** Call it every frame. */
  look(now: number): void {
    if (now - this.lookedAt < LOOK_EVERY) return;
    this.lookedAt = now;
    const { world } = this.app;
    const drawn = this.drawn();
    const inView = this.inView();
    const document = this.document();
    if (!document) return;
    const withPicture = new Set<string>();
    for (const id of this.drawnIds(drawn)) {
      if (!this.isVisible(id)) continue;
      let at: string | null = id;
      while (at !== null && !withPicture.has(at)) {
        withPicture.add(at);
        at = document.entities.get(at)?.parent ?? null;
      }
    }
    const always = this.known().icons.filter((icon) => icon.always);
    const empty = [...(this.instance()?.entities ?? [])].filter(([id, entity]) => {
      if (!this.isVisible(id) || !world.has(entity, GlobalTransform2D)) return false;
      const isShown = withPicture.has(id)
        ? !always.some(({ component }) => this.has(entity, component))
        : // A mere place in a figure, like a bone without a picture of its own.
          withPicture.has(outermost(document, id)) && this.iconOf(id) === "place";
      if (isShown) return false;
      const place = this.markerPlace(id);
      return place !== null && rectContains(inView, place.x, place.y);
    });
    this.empty = [new Set(empty.map(([id]) => id)), this.empty[0]];
  }

  /** In the corner of a frame that is always there, like that of a camera, which often looks at somebody. */
  private markerPlace(id: string): Vec2 | null {
    const matrix = this.matrix(id);
    const entity = this.entity(id);
    if (!matrix || entity === undefined) return null;
    const frame = this.outlinesOf(entity)
      .filter(({ always }) => always)
      .flatMap((def) => def.outlines(this.view, entity))
      .flatMap(pointsOf);
    if (frame.length === 0) return { x: matrix.tx, y: matrix.ty };
    // Not the upper left one: the tools are there.
    const { x, y, height } = around(frame);
    const inside = FRAME_INSET * this.view.pixel;
    return { x: x + inside, y: y + height - inside };
  }

  private iconOf(id: string): IconSource {
    return this.view.editor.iconOf(this.document()?.entities.get(id)?.components ?? {});
  }

  private isDrawn(id: string): boolean {
    const entity = this.entity(id);
    return entity !== undefined && this.render.drawnPartsOf(entity).length > 0;
  }

  private drawnIds(drawn = this.drawn()): string[] {
    const entities = this.instance()?.entities ?? [];
    return [...entities].flatMap(([id, entity]) => (drawn.has(entity) ? [id] : []));
  }

  private drawn(): ReadonlySet<EntityId> {
    return new Set(this.render.drawnParts().map(({ entity }) => entity));
  }

  /** Outlines that are there without being selected. */
  alwaysShown(): readonly string[] {
    const { components, world } = this.app;
    const defs = this.known()
      .outlines.filter(({ always }) => always)
      .flatMap(({ component }) => components.get(component) ?? []);
    return [...(this.instance()?.entities ?? [])].flatMap(([id, entity]) =>
      this.isVisible(id) && defs.some((def) => world.has(entity, def)) ? [id] : [],
    );
  }

  private currentFile(): string | null {
    return this.document()?.file ?? this.view.editor?.ui?.state?.file ?? null;
  }

  isVisible(id: string): boolean {
    if (!isViewportVisible(this.currentFile(), this.document(), id, this.mode === "play"))
      return false;
    if (!this.render.screenLayersHidden) return true;
    const entity = this.entity(id);
    const [part] = entity === undefined ? [] : this.render.drawnPartsOf(entity);
    return !(part && this.isOnScreen(part.layer));
  }

  isEligible(id: string): boolean {
    return isViewportEditable(this.currentFile(), this.document(), id, this.mode === "play");
  }

  private get render() {
    return this.app.get(Render);
  }

  private entity(id: string): EntityId | undefined {
    return this.instance()?.entities.get(id);
  }

  private inView(): Rect {
    const { width, height } = this.render.size;
    return around(cornersOf({ x: 0, y: 0, width, height }, this.fromCanvas()));
  }

  private isOnScreen(layer: number): boolean {
    return this.render.layers.defs[layer]?.space === "screen";
  }

  private fromCanvas(): Mat2d {
    const view = this.canvasView ?? this.render.views[0];
    if (!view) throw new Error("[editor] nothing is on the screen");
    if (view.kind === "3d")
      throw new Error(`[editor] camera ${view.camera} requires a spatial ray`);
    return mat2d.invert(mat2d.identity(), view.matrix);
  }

  private toWorld(layer: number, matrix: Readonly<Mat2d>): Readonly<Mat2d> {
    if (!this.isOnScreen(layer)) return matrix;
    const screenTransform = this.render.screenLayerTransform;
    if (!screenTransform) {
      return mat2d.multiply(mat2d.identity(), this.fromCanvas(), matrix);
    }
    const view = this.canvasView ?? this.render.views[0];
    if (view?.kind === "2d" && screenTransform === view.matrix) return matrix;
    const stageToWorld = mat2d.multiply(mat2d.identity(), this.fromCanvas(), screenTransform);
    return mat2d.multiply(mat2d.identity(), stageToWorld, matrix);
  }

  private isOn(part: DrawnPart, x: number, y: number): boolean {
    const { entity, bounds } = part;
    const matrix = this.toWorld(part.layer, part.matrix);
    const inverse = inverseOf(matrix);
    if (!inverse) return false;
    const at = mat2d.transformPoint({ x: 0, y: 0 }, inverse, x, y);
    // Thin lines would be hard to hit.
    const reach = (REACH * this.view.pixel) / Math.hypot(matrix.a, matrix.b);
    if (part.hit) {
      if (!rectContains(grown(bounds, reach), at.x, at.y) || !part.hit(at.x, at.y, reach))
        return false;
    } else if (!rectContains(bounds, at.x, at.y)) return false;
    return this.boundsOf(entity)?.hit?.(this.view, entity, x, y) !== false;
  }

  private boundsOf(entity: EntityId): EntityBounds | undefined {
    return this.known().bounds.find(({ component }) => this.has(entity, component));
  }

  private outlinesOf(entity: EntityId): readonly EntityOutline[] {
    return this.known().outlines.filter(({ component }) => this.has(entity, component));
  }

  private has(entity: EntityId, component: string): boolean {
    const def = this.app.components.get(component);
    return def !== undefined && this.app.world.has(entity, def);
  }
}
