import type { EntityId } from "@takten/ecs";
import {
  replaceTerrainSource,
  Terrain3D,
  terrainSource,
  type TerrainField,
} from "@takten/graphics3d";
import { createTerrainStroke, type TerrainStroke } from "@takten/graphics3d/authoring";
import type { Vec2 } from "@takten/math";
import type { View3D } from "@takten/render";
import { InstancedMesh, Mesh, type Group, type Object3D } from "three";

import { terrain } from "../messages/terrain";
import { Store } from "../store";
import { UserError } from "../userError";
import type { EditView } from "./editView";
import { terrainCursor } from "./terrainCursor";
import { TerrainDensityPreview } from "./terrainDensity";
import { terrainFiles } from "./terrainFiles";
import { terrainHit } from "./terrainPick";

// A visible batch retains the individual mesh as a hidden placement.
function displayedMesh(root: Object3D | undefined) {
  if (!(root instanceof Mesh) || Array.isArray(root.material) || !root.material.visible) return;
  if (root.visible && root.layers.isEnabled(0)) return root;
  return root.parent?.children.some(
    (item) =>
      item instanceof InstancedMesh &&
      item.visible &&
      item.layers.isEnabled(0) &&
      item.userData.world === root.userData.world &&
      item.userData.entities?.includes(root.userData.entity),
  )
    ? root
    : undefined;
}

function selectedTile(view: EditView, mesh: Mesh | undefined, camera: View3D) {
  const { editor, app } = view;
  const { world } = app;
  const { file: scene, selection } = editor.ui.state;
  const [id] = selection;
  if (!scene || !id || selection.length !== 1 || (mesh && !mesh.matrixWorld.determinant())) return;
  const entity = view.entity(id);
  if (entity === undefined || !world.has(entity, Terrain3D)) return;
  const { source, x, z, endX, endZ, stride } = world.get(entity, Terrain3D);
  if (
    !source.endsWith(terrainFiles.suffix) ||
    !editor.extensions.state.dataFiles.includes(terrainFiles)
  )
    return;
  const file = editor.assetFileOf(source);
  const { documents, status, data } = editor.connection.state;
  const content = data.get(file);
  if (!content) return;
  const restored = world.restoreCount;
  const valid = () =>
    editor.view.state.current === view &&
    editor.ui.state.file === scene &&
    editor.ui.state.selection === selection &&
    editor.connection.state.connection === "open" &&
    editor.connection.state.documents === documents &&
    editor.connection.state.data.get(file) === content &&
    editor.connection.state.status.revision === status.revision &&
    editor.running.state.resolved === null &&
    !editor.activePose &&
    restored === world.restoreCount &&
    view.entity(id) === entity &&
    world.isActive(entity) &&
    world.has(entity, Terrain3D) &&
    world.getField(entity, Terrain3D, "visible") &&
    world.getField(entity, Terrain3D, "source") === source &&
    view.shapes.isEligible(id) &&
    editor.lockOf(id, Terrain3D.name, "source") === null;
  if (!valid()) return;
  const field = terrainSource(app, source);
  const bounds = { x, z, endX: endX || field.columns, endZ: endZ || field.rows };
  return { mesh, camera, source, file, content, field, bounds, stride, valid };
}

type Tile = NonNullable<ReturnType<typeof selectedTile>>;
type Options = Required<
  Pick<TerrainStroke, "shape" | "radius" | "strength" | "color" | "density">
> & {
  mode: TerrainStroke["mode"] | "erase";
};
interface Stroke {
  readonly tile: Tile;
  readonly field: TerrainField;
  readonly path: ReturnType<typeof createTerrainStroke>;
  hit: { x: number; z: number } | undefined;
  preview: TerrainField;
}

/** A provisional stroke belongs only to the edit App. The session sees one path on release. */
export class TerrainBrush {
  readonly options = new Store<Options>({
    mode: "raise",
    shape: "circle",
    radius: 2,
    strength: 0.5,
    color: 0xb58c55,
    density: 1,
  });
  private tile?: Tile;
  private source?: string;
  private over?: Vec2;
  private cursor?: ReturnType<typeof terrainCursor>;
  private plants?: TerrainDensityPreview;
  private active?:
    { kind: "drawing"; pointer: number; stroke: Stroke } | { kind: "saving"; stroke: Stroke };

  constructor(
    private readonly view: EditView,
    private readonly element: Pick<
      HTMLElement,
      "setPointerCapture" | "hasPointerCapture" | "releasePointerCapture"
    >,
  ) {
    this.options.subscribe(() => view.spatial?.redraw());
  }

  get pointer() {
    return this.active?.kind === "drawing" ? this.active.pointer : undefined;
  }

  get enabled() {
    return this.view.editor.viewport.state.tool === "terrain";
  }

  show(root: Object3D | undefined, camera: View3D) {
    const mesh = displayedMesh(root);
    this.tile = selectedTile(this.view, mesh, camera);
    if (!this.tile) {
      this.clear();
      return false;
    }
    // A culled tile can reappear while the same stroke is still captured.
    if (!mesh) this.breakLine();
    if (this.source !== this.tile.source) {
      this.clearPlants();
      this.source = this.tile.source;
      const { field } = this.tile;
      const spacing = Math.max(field.width / field.columns, field.depth / field.rows);
      this.options.set({ radius: Number((2 * spacing).toPrecision(3)) });
    }
    return true;
  }

  draw(group: Group, roots: ReadonlyMap<EntityId, Object3D>) {
    this.cursor?.mesh.removeFromParent();
    if (!this.enabled || !this.tile) {
      this.clearPlants();
      this.cursor?.dispose();
      this.cursor = undefined;
      return;
    }
    const { mesh, camera, source, field } = this.tile;
    const point =
      this.active?.kind === "drawing"
        ? this.active.stroke.hit
        : mesh && this.over && terrainHit(mesh, camera, this.over, this.tile);
    const options = this.active?.stroke.path.input ?? this.options.state;
    if ((options.mode === "density" || options.mode === "erase") && field.density) {
      const plants = (this.plants ??= new TerrainDensityPreview());
      const { world } = this.view.app;
      plants.begin(field, point);
      for (const [entity, root] of roots) {
        if (!world.has(entity, Terrain3D)) continue;
        const tile = world.get(entity, Terrain3D);
        if (tile.source !== source || !tile.visible) continue;
        const surface = displayedMesh(root);
        if (surface) plants.show(group, surface, tile);
      }
      plants.end();
    } else this.clearPlants();
    if (!mesh || !point) return;
    const color = options.mode === "paint" ? options.color : undefined;
    if (!this.cursor || this.cursor.shape !== options.shape || this.cursor.color !== color) {
      this.cursor?.dispose();
      this.cursor = terrainCursor(mesh, options.shape, color);
    }
    this.cursor.place(mesh, point, options.radius);
    group.add(this.cursor.mesh);
  }

  leave() {
    this.over = undefined;
    this.cursor?.mesh.removeFromParent();
    this.breakLine();
  }

  private clearPlants() {
    this.plants?.dispose();
    this.plants = undefined;
  }

  private breakLine() {
    if (this.active?.kind === "drawing" && this.active.stroke.hit) {
      this.active.stroke.hit = undefined;
      this.active.stroke.path.add(undefined);
    }
  }

  clear() {
    this.cancel();
    this.clearPlants();
    this.cursor?.dispose();
    this.cursor = undefined;
    this.tile = undefined;
  }

  exit() {
    if (!this.enabled) return false;
    this.clear();
    this.view.editor.viewport.set({ tool: "select" });
    return true;
  }

  start(pointer: number, pixel: Vec2) {
    const tile = this.tile;
    if (!this.enabled || this.active || !tile?.mesh || !tile.valid()) return false;
    const point = terrainHit(tile.mesh, tile.camera, pixel, tile);
    if (!point) return false;
    const field = terrainSource(this.view.app, tile.source);
    const { mode, shape, radius, strength, color, density } = this.options.state;
    const path = createTerrainStroke(field, {
      mode: mode === "erase" ? "density" : mode,
      shape,
      radius,
      strength,
      bounds: tile.bounds,
      ...(mode === "paint" && { color }),
      ...(mode === "density" && { density }),
      ...(mode === "erase" && { density: 0 }),
    });
    path.add(point);
    this.element.setPointerCapture(pointer);
    this.over = pixel;
    this.active = {
      kind: "drawing",
      pointer,
      stroke: { tile, field, path, hit: point, preview: field },
    };
    this.sync();
    return true;
  }

  move(pixel: Vec2) {
    const last = this.over;
    this.over = pixel;
    if (this.active?.kind !== "drawing") return;
    const { stroke } = this.active;
    if (stroke.path.full || (stroke.hit && pixel.x === last?.x && pixel.y === last.y)) return;
    const tile = this.tile;
    stroke.hit = tile?.mesh && terrainHit(tile.mesh, tile.camera, pixel, tile);
    stroke.path.add(stroke.hit);
  }

  /** Collect pointer samples at input rate, build at most one replacement per drawn frame. */
  sync(finish = false) {
    if (this.active?.kind !== "drawing") return;
    const { stroke } = this.active;
    const { tile, path } = stroke;
    if (!this.enabled || !tile.valid()) {
      this.cancel();
      return;
    }
    const next = finish ? path.finish() : path.preview();
    if (next !== stroke.preview) replaceTerrainSource(this.view.app, tile.source, next);
    stroke.preview = next;
  }

  cancel() {
    this.leave();
    if (!this.active) return false;
    const pointer = this.pointer;
    const { tile, field, preview } = this.active.stroke;
    this.active = undefined;
    if (pointer !== undefined && this.element.hasPointerCapture(pointer))
      this.element.releasePointerCapture(pointer);
    const { app, editor } = this.view;
    // AppDataFiles may already have replaced or removed the source while we were drawing.
    if (
      preview !== field &&
      editor.connection.state.data.get(tile.file) === tile.content &&
      terrainSource(app, tile.source) === preview
    )
      replaceTerrainSource(app, tile.source, field);
    return true;
  }

  async end(pixel: Vec2) {
    this.move(pixel);
    this.sync(true);
    if (this.active?.kind !== "drawing") return;
    const { stroke, pointer } = this.active;
    const { tile, preview, path } = stroke;
    if (this.element.hasPointerCapture(pointer)) this.element.releasePointerCapture(pointer);
    if (preview === stroke.field) {
      this.active = undefined;
      return;
    }
    this.active = { kind: "saving", stroke };
    const { editor } = this.view;
    const command = { name: "terrain.stroke", input: { file: tile.file, stroke: path.input } };
    try {
      // Reserve the edit now so an immediate Undo or Save cannot overtake the revision read.
      const expected = editor.connection.request({ type: "list" }).then(({ revision }) => {
        if (this.active?.stroke !== stroke || !this.enabled) return null;
        if (!tile.valid()) throw new UserError(terrain.expired);
        return revision;
      });
      const accepted = await editor.sendAll(command.name, [command], expected);
      if (accepted && this.active?.stroke === stroke) this.active = undefined;
    } finally {
      if (this.active?.stroke === stroke) this.cancel();
    }
  }
}
