import { Assets, validateModelSelection3D, type ModelDescriptor3D } from "@takten/assets";
import { CameraRig3D, cameraShot3D, LocalCamera, type CameraShot3D } from "@takten/camera";
import type { EntityId } from "@takten/ecs";
import { Light3D, Model3D, ModelAnimation3D, type ModelSample3D } from "@takten/graphics3d";
import { affine3D, type Vec3 } from "@takten/math";
import { Collider3D } from "@takten/physics3d";
import type {} from "@takten/physics3d/authoring";
import {
  intersectPlane3D,
  project3D,
  screenRay3D,
  view3D,
  worldOfCamera,
  type View3D,
} from "@takten/render";
import type { PixiRender } from "@takten/render-pixi";
import type { ResolvedDocument } from "@takten/scene";
import {
  addTransform3D,
  applyPreviewOffset3D,
  currentTransform3D,
  GlobalTransform3D,
} from "@takten/transform";
import {
  AmbientLight,
  Box3,
  Box3Helper,
  DirectionalLight,
  Group,
  InstancedMesh,
  Light,
  LineBasicMaterial,
  LineSegments,
  Mesh,
  MeshBasicMaterial,
  OctahedronGeometry,
  PlaneGeometry,
  OrthographicCamera,
  PerspectiveCamera,
  Sphere,
  Vector3,
  type Object3D,
  type Scene,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { TransformControls } from "three/addons/controls/TransformControls.js";

import { normalizeWheelDelta } from "../../ui/zoom";
import { Store } from "../store";
import type { EditView } from "./editView";
import { colliderPose, jointAnchor, type Anchor } from "./physicsGesture";
import { PhysicsShapes, ink, reviewMesh } from "./physicsShapes";
import { CLICK_RANGE } from "./select";
import { SpatialGesture } from "./spatialGesture";
import { SpatialOffsets } from "./spatialOffsets";
import { SpatialSelection } from "./spatialPick";
import type { Space } from "./spatialTransform";
import type { TerrainBrush } from "./terrainBrush";

type Mode = "2d" | "3d" | "camera" | "model";
type Projection = "perspective" | "orthographic";
type Inspection = {
  mode: Mode;
  projection: Projection;
  space: Space;
  anchor: Anchor;
  editShape: boolean;
  terrainAvailable: boolean;
  camera: string | null;
  shot?: CameraShot3D;
};

type InspectionCamera = PerspectiveCamera | OrthographicCamera;
const fov = 50;
const tangent = Math.tan((fov * Math.PI) / 360);
const clip = { near: 0.01, far: 100000 };

// Short segments keep the grid visible where long lines cross the camera plane.
function groundGrid() {
  const size = 100;
  const geometry = new PlaneGeometry(size, size, size, size).rotateX(-Math.PI / 2);
  const edges: number[] = [];
  for (let z = 0; z <= size; z++) {
    for (let x = 0; x <= size; x++) {
      const index = z * (size + 1) + x;
      if (x < size) edges.push(index, index + 1);
      if (z < size) edges.push(index, index + size + 1);
    }
  }
  geometry.setIndex(edges);
  return new LineSegments(
    geometry,
    new LineBasicMaterial({
      color: 0x505b70,
      transparent: true,
      opacity: 0.32,
      depthWrite: false,
      toneMapped: false,
    }),
  );
}

function controls(
  camera: InspectionCamera,
  element: HTMLElement,
  view: EditView,
  redraw: () => void,
) {
  // Register the transform first. It disables orbit synchronously on a handle press.
  const transform = new TransformControls(camera, element);
  const gesture = new SpatialGesture(view, transform);
  const orbit = new OrbitControls(camera, element);
  const group = new Group();
  const inspectionLight = new Group();
  const key = new DirectionalLight(0xffffff, 2.2);
  key.position.set(3, 5, 4);
  inspectionLight.add(new AmbientLight(0xffffff, 1.55), key);
  group.add(gesture.proxy, transform.getHelper(), inspectionLight);
  const events = new AbortController();
  const { signal } = events;
  const selection = new SpatialSelection(view.editor, (id) => view.shapes.isEligible(id));
  const terrain = view.spatial?.terrain;
  let pressed: PointerEvent | undefined;
  let mod = false;
  const cancel = () => {
    pressed = undefined;
    selection.cancel();
    const hadDrag = gesture.cancel();
    const hadStroke = terrain?.cancel();
    orbit.enabled = true;
    redraw();
    return hadDrag || !!hadStroke;
  };
  element.addEventListener(
    "pointerdown",
    (event) => {
      if (gesture.dragging || terrain?.pointer !== undefined) {
        event.stopImmediatePropagation();
        return;
      }
      selection.cancel();
      view.focus();
      if (terrain?.enabled && view.spatial && event.isPrimary && event.button === 0) {
        pressed = undefined;
        if (event.altKey) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (terrain.start(event.pointerId, view.spatial.point(event))) orbit.enabled = false;
        redraw();
        return;
      }
      pressed = event.button === 0 && event.isPrimary ? event : undefined;
    },
    { capture: true, signal },
  );
  element.addEventListener(
    "pointermove",
    (event) => {
      if (terrain?.enabled && view.spatial) {
        if (terrain.pointer !== undefined && terrain.pointer !== event.pointerId) {
          event.stopImmediatePropagation();
          return;
        }
        if (terrain.pointer === event.pointerId || (event.isPrimary && event.buttons === 0)) {
          terrain.move(view.spatial.point(event));
          event.stopImmediatePropagation();
          redraw();
          return;
        }
        terrain.leave();
      }
      mod = event.metaKey || event.ctrlKey;
      if (
        pressed &&
        Math.hypot(event.clientX - pressed.clientX, event.clientY - pressed.clientY) >= CLICK_RANGE
      )
        pressed = undefined;
    },
    { capture: true, signal },
  );
  element.addEventListener("pointerleave", () => terrain?.leave(), { signal });
  element.addEventListener(
    "pointerup",
    (event) => {
      if (!view.spatial || terrain?.pointer !== event.pointerId) return;
      event.stopImmediatePropagation();
      orbit.enabled = true;
      void view.editor.attempt(terrain.end(view.spatial.point(event)).finally(redraw));
      redraw();
    },
    { capture: true, signal },
  );
  transform.addEventListener("mouseDown", () => {
    pressed = undefined;
    orbit.enabled = false;
    gesture.start();
  });
  transform.addEventListener("objectChange", () => {
    const current = view.spatial;
    if (current?.cameraView)
      gesture.move(
        current.cameraView,
        view.editor.viewport.state.snap && !mod,
        current.handleRadius(gesture.proxy.position),
      );
    redraw();
  });
  transform.addEventListener("mouseUp", () => {
    gesture.end();
    orbit.enabled = true;
    redraw();
  });
  orbit.addEventListener("change", redraw);
  element.addEventListener(
    "pointerup",
    (event) => {
      const start = pressed;
      pressed = undefined;
      const spatial = view.spatial;
      if (
        !start ||
        start.pointerId !== event.pointerId ||
        !spatial?.cameraView ||
        spatial.settings.state.mode !== "3d"
      )
        return;
      const { x, y } = spatial.point(event);
      const add = event.shiftKey || event.ctrlKey || event.metaKey;
      const handle = spatial.handleAt(x, y);
      if (handle) return selection.select(handle, add);
      void view.editor.attempt(
        selection.pick(
          spatial.render.spatial,
          spatial.cameraView,
          view.app.world,
          x,
          y,
          add,
          (entity) => view.authorable(entity),
          view.app,
        ),
      );
    },
    { signal },
  );
  element.addEventListener(
    "lostpointercapture",
    (event) => {
      if (gesture.dragging || pressed || terrain?.pointer === event.pointerId) cancel();
    },
    { signal },
  );
  return {
    transform,
    gesture,
    orbit,
    group,
    inspectionLight,
    cancel,
    dispose() {
      cancel();
      events.abort();
      transform.detach();
      transform.dispose();
      orbit.dispose();
      key.dispose();
      group.removeFromParent();
      group.clear();
    },
  };
}

interface Marker {
  id: string;
  x: number;
  y: number;
  mesh: Mesh<OctahedronGeometry, MeshBasicMaterial>;
}

export class SpatialView {
  readonly settings = new Store<Inspection>({
    mode: "2d",
    projection: "perspective",
    space: "world",
    anchor: "a",
    editShape: false,
    terrainAvailable: false,
    camera: null,
  });
  readonly model = new Store<{
    id: string | undefined;
    descriptor: ModelDescriptor3D | undefined;
    error: string | undefined;
  }>({ id: undefined, descriptor: undefined, error: undefined });
  private audition?: AbortController;
  private readonly grid = groundGrid();
  private readonly physics = new PhysicsShapes();
  private review?: { draw: (parent: Group) => void; dispose: () => void };
  private readonly physicsBounds = new Map<EntityId, Box3>();
  private readonly markerGeometry = new OctahedronGeometry(1);
  private readonly markerMaterial = new MeshBasicMaterial({
    depthTest: false,
    depthWrite: false,
    transparent: true,
  });
  private readonly markers: Marker[] = [];
  private readonly outline = new Box3Helper(new Box3(), 0xffbb55);
  private readonly target = new Vector3();
  private readonly places = new Map<
    string,
    { camera: InspectionCamera; target: Vector3; mode: "2d" | "3d" | "model" }
  >();
  private readonly roots = new Map<EntityId, Object3D>();
  private camera: InspectionCamera = new PerspectiveCamera(fov, 1, clip.near, clip.far);
  moves = 0;
  private active: ReturnType<typeof controls> | undefined;
  private offsets?: SpatialOffsets;
  private offsetError?: string;
  private preview: { entity: EntityId; handle: number } | undefined;
  cameraView: View3D | undefined;

  constructor(
    private readonly view: EditView,
    readonly render: PixiRender,
    private readonly element: HTMLElement,
    readonly redraw: () => void,
    readonly terrain?: TerrainBrush,
  ) {}

  get planar() {
    return this.settings.state.mode === "2d";
  }

  remember(file: string) {
    this.disconnect();
    const { mode } = this.settings.state;
    this.places.set(file, {
      camera: this.camera,
      target: this.target.clone(),
      mode: mode === "camera" ? "3d" : mode,
    });
  }

  /** Each open document has its own inspection pose, including model assets. */
  open(file: string, initial: "2d" | "3d" | "model") {
    const place = this.places.get(file);
    if (place) {
      this.camera = place.camera;
      this.target.copy(place.target);
    } else {
      this.target.setScalar(0);
      this.camera = new PerspectiveCamera(fov, 1, clip.near, clip.far);
      this.camera.position.set(6, 5, 8);
    }
    this.settings.set({
      projection: this.camera instanceof OrthographicCamera ? "orthographic" : "perspective",
    });
    this.setMode(place?.mode ?? initial);
    return !place;
  }

  setMode(mode: Mode) {
    this.view.cancelGesture();
    if (mode !== "3d") this.terrain?.exit();
    if (mode === "2d" || mode === "model") this.clearOffsets();
    this.disconnect();
    this.settings.set({ mode });
    this.moves++;
    this.connect();
    this.redraw();
  }

  private disconnect() {
    this.terrain?.clear();
    this.audition?.abort();
    this.audition = undefined;
    this.settings.set({ shot: undefined, terrainAvailable: false });
    this.review?.dispose();
    if (!this.active) return;
    this.target.copy(this.active.orbit.target);
    this.active.dispose();
    this.active = undefined;
    this.render.setSpatialOverlay(undefined);
    this.roots.clear();
    this.physicsBounds.clear();
    this.physics.dispose();
    this.cameraView = undefined;
  }

  private auditionCamera() {
    const { app } = this.view;
    const { element, render } = this;
    const events = new AbortController();
    const { signal } = events;
    const orbitCamera = () => {
      const view = render.displayedViews[0];
      if (
        view?.kind !== "3d" ||
        !cameraShot3D(view) ||
        worldOfCamera(view, app.world) !== app.world
      )
        return;
      const { camera } = view;
      return app.world.has(camera, CameraRig3D) &&
        app.world.get(camera, CameraRig3D).mode === "orbit"
        ? camera
        : undefined;
    };
    let drag: { camera: EntityId; last: PointerEvent } | undefined;
    element.addEventListener(
      "pointerdown",
      (event) => {
        if (!event.isPrimary || event.button !== 0) return;
        const camera = orbitCamera();
        if (camera === undefined) return;
        this.view.focus();
        element.setPointerCapture(event.pointerId);
        drag = { camera, last: event };
      },
      { signal },
    );
    element.addEventListener(
      "pointermove",
      (event) => {
        if (!drag || drag.last.pointerId !== event.pointerId || drag.camera !== orbitCamera())
          return;
        const radians = Math.PI / element.clientHeight;
        app.get(LocalCamera).orbit(drag.camera, {
          yaw: (drag.last.clientX - event.clientX) * radians,
          pitch: (event.clientY - drag.last.clientY) * radians,
        });
        drag.last = event;
        this.redraw();
      },
      { signal },
    );
    element.addEventListener(
      "lostpointercapture",
      (event) => {
        if (event.pointerId === drag?.last.pointerId) drag = undefined;
      },
      { signal },
    );
    signal.addEventListener("abort", () => {
      if (drag && element.hasPointerCapture(drag.last.pointerId))
        element.releasePointerCapture(drag.last.pointerId);
    });
    element.addEventListener(
      "wheel",
      (event) => {
        const camera = orbitCamera();
        if (camera === undefined) return;
        event.preventDefault();
        app.get(LocalCamera).orbit(camera, { distance: normalizeWheelDelta(event).y * 0.01 });
        this.redraw();
      },
      { signal, passive: false },
    );
    return events;
  }

  private connect() {
    const { mode } = this.settings.state;
    if (this.active || this.audition || this.view.editor.running.state.resolved) return;
    if (mode === "camera") {
      this.audition = this.auditionCamera();
      return;
    }
    if (mode !== "3d" && mode !== "model") return;
    this.active = controls(this.camera, this.element, this.view, this.redraw);
    this.active.orbit.target.copy(this.target);
    this.active.orbit.update();
    this.active.orbit.addEventListener("change", () => {
      this.moves++;
    });
    this.render.setSpatialOverlay(this.draw);
  }

  running() {
    if (this.view.editor.running.state.resolved) {
      this.clearOffsets();
      this.disconnect();
    } else this.connect();
  }

  switchProjection() {
    this.disconnect();
    const previous = this.camera;
    if (previous instanceof OrthographicCamera) {
      const distance = previous.top / (previous.zoom * tangent);
      this.camera = new PerspectiveCamera(fov, 1, clip.near, clip.far);
      this.camera.position
        .copy(previous.position)
        .sub(this.target)
        .setLength(distance)
        .add(this.target);
    } else {
      const half = previous.position.distanceTo(this.target) * tangent;
      this.camera = new OrthographicCamera(-half, half, half, -half, clip.near, clip.far);
      this.camera.position.copy(previous.position);
    }
    this.settings.set({
      projection: this.camera instanceof OrthographicCamera ? "orthographic" : "perspective",
    });
    this.moves++;
    this.connect();
    this.redraw();
  }

  zoom(factor: number) {
    if (this.active?.orbit.enabled) this.active.orbit.dollyIn(1 / factor);
  }

  reviewCollision(
    body: string,
    parts: readonly {
      vertices: readonly number[];
      indices: readonly number[];
      color: number;
      child?: string;
    }[],
  ) {
    this.review?.dispose();
    const group = new Group();
    const meshes = parts.map(({ child, vertices, indices, color }) => ({
      child,
      ...reviewMesh(vertices, indices, color),
    }));
    for (const mesh of meshes) group.add(mesh.outline);
    const draw = (parent: Group) => {
      const owner = this.view.entity(body);
      if (owner === undefined) {
        group.removeFromParent();
        return;
      }
      const { world } = this.view.app;
      const origin = affine3D.decompose(
        applyPreviewOffset3D(world, owner, currentTransform3D(world, owner)),
      );
      for (const { child, outline } of meshes) {
        const entity = child ? this.view.entity(child) : undefined;
        const pose =
          entity !== undefined && world.has(entity, Collider3D)
            ? colliderPose(world, entity, world.get(entity, Collider3D))
            : origin;
        outline.position.copy(pose);
        outline.quaternion.set(pose.qx, pose.qy, pose.qz, pose.qw).normalize();
      }
      parent.add(group);
    };
    const dispose = () => {
      if (this.review?.dispose !== dispose) return;
      this.review = undefined;
      group.removeFromParent();
      for (const mesh of meshes) mesh.dispose();
      this.redraw();
    };
    this.review = { draw, dispose };
    this.redraw();
    return dispose;
  }

  setPhysicsTool(settings: { anchor: Anchor } | { editShape: boolean }) {
    this.cancel();
    this.settings.set(settings);
    this.redraw();
  }

  switchSpace() {
    this.cancel();
    this.settings.set({ space: this.settings.state.space === "local" ? "world" : "local" });
    this.redraw();
  }

  cancel() {
    return this.active?.cancel() ?? false;
  }

  point({ clientX, clientY }: { clientX: number; clientY: number }) {
    const bounds = this.element.getBoundingClientRect();
    return {
      x: ((clientX - bounds.left) * this.render.size.width) / bounds.width,
      y: ((clientY - bounds.top) * this.render.size.height) / bounds.height,
    };
  }

  placement(event: { clientX: number; clientY: number }): Vec3 | undefined {
    if (this.settings.state.mode !== "3d" || !this.cameraView) return;
    const { x, y } = this.point(event);
    const ray = screenRay3D(this.cameraView, x, y);
    return ray && intersectPlane3D(ray, { x: 0, y: 0, z: 0 }, { x: 0, y: 1, z: 0 });
  }

  private units(depth: number) {
    const span =
      this.camera instanceof PerspectiveCamera
        ? depth * tangent
        : this.camera.top / this.camera.zoom;
    return (2 * span) / this.render.size.height;
  }

  handleRadius(point: Vec3) {
    const p = this.cameraView && project3D(this.cameraView, point);
    return p?.kind === "visible" ? this.units(p.depth) * 80 : 1;
  }

  handleAt(x: number, y: number) {
    return this.markers.find((mark) => Math.hypot(x - mark.x, y - mark.y) <= 9)?.id;
  }

  frame(ids: readonly string[]) {
    if (!this.active || this.active.gesture.dragging || this.terrain?.pointer !== undefined) return;
    const bounds = new Box3();
    const { world } = this.view.app;
    const include = (entity: EntityId) => {
      const root = this.roots.get(entity);
      const physical = this.physicsBounds.get(entity);
      if (physical) bounds.union(physical);
      if (root) bounds.expandByObject(root);
      else if (!physical && world.has(entity, GlobalTransform3D)) {
        const m = applyPreviewOffset3D(world, entity, world.get(entity, GlobalTransform3D));
        bounds.expandByPoint(new Vector3(m.m03, m.m13, m.m23));
      }
    };
    if (this.preview) include(this.preview.entity);
    const doc = this.view.editor.document;
    if (doc.kind === "ok") {
      for (const item of doc.resolved.entities.values()) {
        if (!this.view.shapes.isVisible(item.id)) continue;
        if (!item.components.Transform3D && !item.components.Collider3D && !item.components.Joint3D)
          continue;
        let ancestor: string | null | undefined = item.id;
        if (ids.length) {
          while (ancestor && !ids.includes(ancestor))
            ancestor = doc.resolved.entities.get(ancestor)?.parent;
          if (!ancestor) continue;
        }
        const entity = this.view.entity(item.id);
        if (entity !== undefined) include(entity);
      }
    }
    if (bounds.isEmpty()) return;
    const { center, radius } = bounds.getBoundingSphere(new Sphere());
    const { width, height } = this.render.size;
    const half = Math.max(radius, 0.5) * 1.25 * Math.max(1, height / width);
    const { orbit } = this.active;
    this.camera.position
      .sub(orbit.target)
      .setLength(half / Math.sin((fov * Math.PI) / 360))
      .add(center);
    orbit.target.copy(center);
    if (this.camera instanceof OrthographicCamera) this.camera.zoom = this.camera.top / half;
    orbit.update();
    this.redraw();
  }

  private clearOffsets() {
    this.offsets?.clear();
    this.offsets = undefined;
    this.offsetError = undefined;
  }

  syncGesture(document: ResolvedDocument | null, entities?: ReadonlyMap<string, EntityId>) {
    const active = this.active;
    active?.gesture.cancelInvalid();
    this.terrain?.sync();
    const { app, editor } = this.view;
    const provider = editor.extensions.state.offsets3D;
    const { mode } = this.settings.state;
    const inspecting = mode === "3d" || mode === "camera";
    if (provider && document && entities && inspecting && !editor.running.state.resolved) {
      const offsets = (this.offsets ??= new SpatialOffsets(app));
      try {
        offsets.sync(document, entities, provider.apply);
        this.offsetError = undefined;
      } catch (cause) {
        const message = `${provider.owner} viewportOffsets3D (${document.file}): ${String(cause)}`;
        if (this.offsetError !== message) editor.report(new Error(message, { cause }));
        this.offsetError = message;
      }
    } else if (this.offsets) this.clearOffsets();
    if (!active) return;
    if (!active.gesture.dragging) {
      active.orbit.enabled = this.terrain?.pointer === undefined;
      active.transform.setSpace(this.settings.state.space);
    }
    active.gesture.attach(this.preview ? undefined : this.view.editor.ui.state.selection[0]);
  }

  /** Replace the canvas camera only. The game's texture producers still run. */
  setView() {
    const { editor, app } = this.view;
    const [id] = editor.ui.state.selection;
    const entity = id ? this.view.entity(id) : undefined;
    const game =
      entity !== undefined
        ? this.render.views.find(
            (v) =>
              v.kind === "3d" && v.camera === entity && worldOfCamera(v, app.world) === app.world,
          )
        : undefined;
    this.settings.set({ camera: game && id ? id : null });
    this.updateModel(id);
    if (this.planar) return false;
    if (this.settings.state.mode === "camera") {
      if (game?.kind === "3d") {
        this.render.onPresented(game, () => this.settings.set({ shot: cameraShot3D(game) }));
        this.render.setViews([game], this.render.targetViews);
        this.render.setScreenLayersHidden?.(!editor.viewport.state.ui);
        this.render.setScreenLayerTransform?.(undefined);
        return true;
      }
      this.setMode("3d");
    }
    const { width, height } = this.render.size;
    if (!this.active || !width || !height) return true;
    const { camera } = this;
    if (camera instanceof PerspectiveCamera) camera.aspect = width / height;
    else {
      camera.right = (camera.top * width) / height;
      camera.left = -camera.right;
    }
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    const { position: p, quaternion: q } = camera;
    const pose = affine3D.fromTRS(affine3D.identity(), {
      x: p.x,
      y: p.y,
      z: p.z,
      qx: q.x,
      qy: q.y,
      qz: q.z,
      qw: q.w,
      scaleX: 1,
      scaleY: 1,
      scaleZ: 1,
    });
    this.cameraView = view3D({
      pose,
      viewport: { x: 0, y: 0, width, height },
      clearColor: 0x242831,
      projection:
        camera instanceof PerspectiveCamera
          ? { kind: "perspective", fovY: (fov * Math.PI) / 180, ...clip }
          : { kind: "orthographic", height: (2 * camera.top) / camera.zoom, ...clip },
    });
    this.render.setViews([this.cameraView], this.render.targetViews);
    this.render.setScreenLayerTransform?.(undefined);
    this.render.setScreenLayersHidden?.(true);
    return true;
  }

  private readonly draw = (scene: Scene) => {
    const { active, cameraView, view } = this;
    if (!active || !cameraView) return;
    const { world } = view.app;
    const { editor } = view;
    this.roots.clear();
    let lit = scene.environment !== null;
    for (const root of scene.children) {
      if (root instanceof Light && root.visible) lit = true;
      if (
        (root instanceof Mesh || root instanceof Group) &&
        root.userData.world === world &&
        root.userData.entity !== undefined
      ) {
        this.roots.set(root.userData.entity, root);
      }
    }
    active.inspectionLight.visible = this.settings.state.mode === "3d" && !lit;
    const [id] = editor.ui.state.selection;
    const entity = id && view.shapes.isEligible(id) ? view.entity(id) : undefined;
    const selected = entity !== undefined ? this.roots.get(entity) : undefined;
    if (this.terrain && this.settings.state.mode === "3d") {
      // Batched instances retain their individual mesh as an invisible placement.
      const surface =
        selected instanceof Mesh &&
        ((selected.visible && selected.layers.isEnabled(0)) ||
          scene.children.some(
            (item) =>
              item instanceof InstancedMesh &&
              item.visible &&
              item.layers.isEnabled(0) &&
              item.userData.world === world &&
              item.userData.entities?.includes(entity),
          ))
          ? selected
          : undefined;
      const terrainAvailable = this.terrain.show(surface, cameraView);
      this.settings.set({ terrainAvailable });
      if (terrainAvailable) this.terrain.draw(active.group);
      else this.terrain.exit();
    }
    if (selected && !this.terrain?.enabled) {
      this.outline.box.setFromObject(selected);
      active.group.add(this.outline);
    } else this.outline.removeFromParent();
    this.grid.visible = !this.preview && editor.viewport.state.grid;
    active.group.add(this.grid);
    this.drawMarkers(cameraView, active.group);
    this.review?.draw(active.group);
    active.transform.setSize(560 / this.render.size.height);
    scene.add(active.group);
    return () => {
      active.group.removeFromParent();
    };
  };

  private drawMarkers(camera: View3D, group: Group) {
    const { editor, app } = this.view;
    const doc = editor.document;
    let count = 0;
    this.physicsBounds.clear();
    if (doc.kind === "ok" && !this.terrain?.enabled) {
      for (const { id, components } of doc.resolved.entities.values()) {
        if (!this.view.shapes.isVisible(id)) continue;
        const entity = this.view.entity(id);
        if (entity === undefined) continue;
        const selected = editor.ui.state.selection.includes(id);
        const at = new Vector3();
        if (components.Joint3D) {
          const a = jointAnchor(app.world, entity, "a").point;
          const b = jointAnchor(app.world, entity, "b").point;
          this.physics.joint(a, b, selected ? ink.selected : ink.joint);
          this.physicsBounds.set(
            entity,
            new Box3().setFromPoints([new Vector3().copy(a), new Vector3().copy(b)]),
          );
          at.copy(this.settings.state.anchor === "a" ? a : b);
        } else if (components.Collider3D) {
          const shape = app.world.get(entity, Collider3D);
          const pose = colliderPose(app.world, entity, shape);
          const outline = this.physics.shape(
            entity,
            pose,
            shape,
            selected ? ink.selected : shape.sensor ? ink.sensor : ink.solid,
            editor.registry.geometry3D?.shapes?.[shape.geometry],
          );
          if (outline) this.physicsBounds.set(entity, new Box3().setFromObject(outline));
          at.copy(pose);
        } else if (components.Transform3D) {
          const m = applyPreviewOffset3D(
            app.world,
            entity,
            app.world.get(entity, GlobalTransform3D),
          );
          at.set(m.m03, m.m13, m.m23);
        } else continue;
        if (
          components.Model3D ||
          components.Primitive3D ||
          components.Terrain3D ||
          components.Billboard3D ||
          !this.view.shapes.isEligible(id)
        )
          continue;
        const pixel = project3D(camera, at);
        if (pixel.kind === "clipped") continue;
        const marker = (this.markers[count] ??= {
          id,
          x: 0,
          y: 0,
          mesh: new Mesh(this.markerGeometry, this.markerMaterial.clone()),
        });
        marker.id = id;
        marker.x = pixel.x;
        marker.y = pixel.y;
        marker.mesh.position.copy(at);
        marker.mesh.scale.setScalar(8 * this.units(pixel.depth));
        marker.mesh.material.color.setHex(
          editor.ui.state.selection.includes(id)
            ? 0xffb34a
            : components.Light3D
              ? 0xffdc77
              : components.Camera3D
                ? 0x7cd8ff
                : 0xe5e8eb,
        );
        marker.mesh.renderOrder = 1000;
        group.add(marker.mesh);
        count++;
      }
    }
    this.physics.finish();
    group.add(this.physics.group);
    while (this.markers.length > count) {
      const marker = this.markers.pop()!;
      marker.mesh.removeFromParent();
      marker.mesh.material.dispose();
    }
  }

  openModel(path: string) {
    const { app } = this.view;
    const handle = app.get(Assets).byPath("model3d", path);
    const { world } = app;
    const entity = world.spawn();
    addTransform3D(world, entity);
    world.add(entity, Model3D, { source: handle });
    world.add(entity, ModelAnimation3D, {
      playing: false,
      playing2: false,
      mode: "clamp",
      mode2: "clamp",
    });
    const light = world.spawn();
    addTransform3D(world, light);
    world.add(light, Light3D, { kind: "ambient", intensity: 2.5 });
    this.preview = { entity, handle };
  }

  closeDocument() {
    this.clearOffsets();
    this.cancel();
    this.terrain?.exit();
    this.roots.clear();
    if (this.preview) {
      this.view.app.get(Assets).release([this.preview.handle]);
      this.preview = undefined;
      this.setMode("2d");
    }
    this.model.set({ id: undefined, descriptor: undefined, error: undefined });
  }

  sample(scene: string, sample: ModelSample3D) {
    if (!this.preview) return;
    const { world } = this.view.app;
    world.set(this.preview.entity, Model3D, { scene });
    world.set(this.preview.entity, ModelAnimation3D, sample);
    this.redraw();
  }

  /** Resolve a renderer error to the same source location used by project checks. */
  modelProblem(): string | undefined {
    const { editor, app } = this.view;
    const doc = editor.document;
    const { spatial } = this.render;
    if (doc.kind !== "ok" || spatial.kind !== "rendered") return;
    for (const { id, components } of doc.resolved.entities.values()) {
      const {
        Model3D: model,
        ModelAnimation3D: animation,
        Surface3D: surface,
        Outline3D: outline,
      } = components;
      if (!model) continue;
      const entity = this.view.entity(id);
      if (entity === undefined || !app.world.has(entity, Model3D)) continue;
      const handle =
        app.world.getField(entity, Model3D, "skin") ||
        app.world.getField(entity, Model3D, "source");
      if (!handle) continue;
      const descriptor = spatial.model(handle);
      if (!descriptor) continue;
      const location = `${doc.file} entity "${id}"`;
      const scene = String(model.scene ?? "");
      try {
        validateModelSelection3D(location, descriptor, {
          scene,
          clip: String(animation?.clip ?? ""),
          part: outline?.scope === "subtree" ? undefined : String(outline?.part ?? ""),
          material: surface ? String(surface.slot ?? "") : undefined,
          blend: surface?.alphaMode === "blend",
        });
        if (components.SurfaceOverride3D?.slot)
          validateModelSelection3D(location + " SurfaceOverride3D.slot", descriptor, {
            scene,
            material: String(components.SurfaceOverride3D.slot),
          });
        if (animation?.clip2)
          validateModelSelection3D(location + " ModelAnimation3D.clip2", descriptor, {
            scene,
            clip: String(animation.clip2),
          });
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        return error.message;
      }
    }
    return undefined;
  }

  private updateModel(id: string | undefined) {
    const { world } = this.view.app;
    const entity = id ? this.view.entity(id) : undefined;
    const handle =
      this.preview?.handle ??
      (entity !== undefined && world.has(entity, Model3D)
        ? world.getField(entity, Model3D, "source")
        : undefined);
    const descriptor =
      handle && this.render.spatial.kind === "rendered"
        ? this.render.spatial.model(handle)
        : undefined;
    const error =
      handle && !descriptor
        ? this.view.app
            .get(Assets)
            .failures()
            .find((f) => f.handle === handle)?.error.message
        : undefined;
    this.model.set({ id, descriptor, error });
  }

  dispose() {
    this.closeDocument();
    this.disconnect();
    this.places.clear();
    this.grid.geometry.dispose();
    this.grid.material.dispose();
    this.outline.dispose();
    for (const { mesh } of this.markers) mesh.material.dispose();
    this.markerMaterial.dispose();
    this.markerGeometry.dispose();
  }
}
