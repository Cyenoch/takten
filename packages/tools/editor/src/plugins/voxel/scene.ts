import {
  pickVoxel,
  voxelColor,
  voxelCrease,
  voxelCreases,
  voxelPlane,
  type VoxelAxis,
  type VoxelBox,
  type VoxelGrid,
  type VoxelPoint,
} from "@takten/voxel";
import {
  AmbientLight,
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Color,
  DirectionalLight,
  EdgesGeometry,
  InstancedBufferAttribute,
  InstancedMesh,
  LineBasicMaterial,
  LineSegments,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshLambertMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  Raycaster,
  Scene,
  Vector2,
  Vector3,
  WebGLRenderer,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { canvasColor } from "../../client/api";
import type { Surface } from "./work";

export const projections = [
  "iso",
  "front",
  "back",
  "left",
  "right",
  "top",
  "bottom",
  "perspective",
] as const;
export type Projection = (typeof projections)[number];
export type Finish = "shaded" | "raw" | "wire" | "silhouette" | "components" | "contacts";
export type Plane = {
  axis: VoxelAxis;
  layer: number;
  slice: boolean;
  lock: boolean;
  grid: boolean;
};
export type Hit = NonNullable<ReturnType<typeof pickVoxel>>;
export type Pick = { cell: VoxelPoint; hit?: Hit | undefined };
const directions: Record<Projection, VoxelPoint> = {
  iso: [1, 0.8, 1.4],
  front: [0, 0, 1],
  back: [0, 0, -1],
  left: [-1, 0, 0],
  right: [1, 0, 0],
  top: [0, 1, 0],
  bottom: [0, -1, 0],
  perspective: [1, 0.8, 1.4],
};
export type CameraView = {
  position: VoxelPoint;
  target: VoxelPoint;
  zoom: number;
  projection: Projection;
};

function planeLines(size: VoxelPoint, plane: Plane) {
  const axis = "xyz".indexOf(plane.axis);
  const points: number[] = [];
  for (const i of [1, 2]) {
    const a = (axis + i) % 3,
      b = (axis + 3 - i) % 3;
    const p = [0, 0, 0];
    p[axis] = plane.layer + 0.5;
    for (let n = 0; n <= size[a]!; n++) {
      p[a] = n;
      p[b] = 0;
      points.push(...p);
      p[b] = size[b]!;
      points.push(...p);
    }
  }
  return new BufferGeometry().setAttribute(
    "position",
    new BufferAttribute(Float32Array.from(points), 3),
  );
}

export function visibleGrid(
  grid: VoxelGrid,
  plane: Plane,
  solo: string | undefined,
  op: string | undefined,
) {
  if (!plane.slice && !solo) return grid;
  const axis = "xyz".indexOf(plane.axis);
  const { size } = grid.doc;
  const step = [1, size[0], size[0] * size[1]][axis]!;
  const refs = grid.operations.map((ref) => ref.part === solo && (!op || ref.id === op));
  const cells = grid.cells.slice();
  for (let i = 0; i < cells.length; i++) {
    if (
      (plane.slice && Math.floor(i / step) % size[axis]! !== plane.layer) ||
      (solo && !refs[grid.owners[i]! - 1] && !refs[grid.writers[i]! - 1])
    )
      cells[i] = 0;
  }
  return { ...grid, cells };
}

function exposed(grid: VoxelGrid) {
  const {
    cells,
    doc: {
      size: [w, h, d],
    },
  } = grid;
  const layer = w * h,
    indices: number[] = [];
  for (let i = 0; i < cells.length; i++) {
    if (!cells[i]) continue;
    const x = i % w,
      y = Math.floor(i / w) % h;
    if (
      !x ||
      x === w - 1 ||
      !y ||
      y === h - 1 ||
      i < layer ||
      i >= layer * (d - 1) ||
      !cells[i - 1] ||
      !cells[i + 1] ||
      !cells[i - w] ||
      !cells[i + w] ||
      !cells[i - layer] ||
      !cells[i + layer]
    )
      indices.push(i);
  }
  return indices;
}

// Work in the box's local coordinates. Ignoring the normal component leaves
// the same four edges as the two texture axes of a delivered surface.
const shadeContacts: MeshBasicMaterial["onBeforeCompile"] = (shader) => {
  shader.vertexShader =
    `attribute float contactMask;
varying vec3 vCell;
flat varying int vContact;
` +
    shader.vertexShader.replace(
      "#include <begin_vertex>",
      `#include <begin_vertex>
  vCell = position * (1.0 - abs(normal));
  vContact = int(contactMask);`,
    );
  shader.fragmentShader =
    `precision highp float;
varying vec3 vCell;
flat varying int vContact;
` +
    shader.fragmentShader.replace(
      "#include <color_fragment>",
      `#include <color_fragment>
  if (vContact != 0) {
    const float limit = 0.5 - 1.0 / ${voxelCrease.resolution}.0;
    ivec3 mask = ivec3(vContact) >> ivec3(0, 2, 4);
    ivec3 edge = ivec3(greaterThan(vCell, vec3(limit))) + 2 * ivec3(lessThan(vCell, vec3(-limit)));
    if (any(notEqual(mask & edge, ivec3(0)))) {
      vec4 texel = sRGBTransferOETF(diffuseColor);
      texel.rgb = floor(texel.rgb * (255.0 * ${voxelCrease.shade})) / 255.0;
      diffuseColor = sRGBTransferEOTF(texel);
    }
  }`,
    );
};

export function createScene(
  canvas: HTMLCanvasElement,
  source: VoxelGrid,
  plane: Plane,
  initial?: CameraView,
) {
  const { size } = source.doc;
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true });
  const scene = new Scene();
  const light = new DirectionalLight(0xffffff, 2.2);
  light.position.set(5, 10, 7);
  scene.add(light, new AmbientLight(0xffffff, 1.55));
  let camera: OrthographicCamera | PerspectiveCamera = new OrthographicCamera();
  let orbit: OrbitControls<OrthographicCamera | PerspectiveCamera> = new OrbitControls(
    camera,
    canvas,
  );
  let projection: Projection = "iso";
  let width = Math.max(1, canvas.clientWidth),
    height = Math.max(1, canvas.clientHeight);
  const box = new BoxGeometry();
  const basic = new MeshBasicMaterial();
  const lit = new MeshLambertMaterial();
  basic.onBeforeCompile = lit.onBeforeCompile = shadeContacts;
  let contacts: InstancedBufferAttribute;
  const marker = new LineSegments(
    new EdgesGeometry(box),
    new LineBasicMaterial({ color: canvasColor.mark, depthTest: false }),
  );
  marker.visible = false;
  marker.renderOrder = 2;
  const grid = new LineSegments(
    new BufferGeometry(),
    new LineBasicMaterial({ transparent: true, opacity: 0.32, color: 0x8893a7, depthWrite: false }),
  );
  const wire = new Mesh(
    new BufferGeometry(),
    new MeshBasicMaterial({ color: 0x141829, wireframe: true }),
  );
  scene.add(grid, marker, wire);
  wire.visible = false;
  let model: InstancedMesh | undefined;
  const window = canvas.ownerDocument.defaultView!;
  let frameRequest = 0;
  const ray = new Raycaster();
  function invalidate() {
    if (!frameRequest) frameRequest = window.requestAnimationFrame(draw);
  }
  function draw() {
    if (frameRequest) window.cancelAnimationFrame(frameRequest);
    frameRequest = 0;
    renderer.render(scene, camera);
  }
  function project() {
    if (camera instanceof PerspectiveCamera) camera.aspect = width / height;
    else {
      camera.left = -width / 2;
      camera.right = width / 2;
      camera.top = height / 2;
      camera.bottom = -height / 2;
    }
    camera.updateProjectionMatrix();
    // Picking can run before the next animation frame. Display the new camera immediately.
    if (model) draw();
  }
  function frame(
    next: Projection,
    bounds: VoxelBox = { min: [0, 0, 0], max: size },
    view?: CameraView,
  ) {
    const center = new Vector3(...bounds.min).lerp(new Vector3(...bounds.max), 0.5);
    const extent = new Vector3(...bounds.max).sub(new Vector3(...bounds.min));
    orbit.dispose();
    projection = next;
    camera =
      next === "perspective"
        ? new PerspectiveCamera(36, width / height, 0.01, 4096)
        : new OrthographicCamera(-1, 1, 1, -1, 0.01, 4096);
    if (next === "top" || next === "bottom") camera.up.set(0, 0, next === "top" ? -1 : 1);
    camera.position
      .set(...directions[next])
      .normalize()
      .multiplyScalar(2 * extent.length() * Math.max(1, height / width))
      .add(center);
    camera.lookAt(center);
    if (camera instanceof OrthographicCamera) {
      const local = camera.quaternion.clone().invert();
      let w = 0,
        h = 0;
      for (let i = 0; i < 8; i++) {
        const corner = new Vector3(i & 1 ? 1 : -1, i & 2 ? 1 : -1, i & 4 ? 1 : -1)
          .multiply(extent)
          .applyQuaternion(local);
        w = Math.max(w, Math.abs(corner.x));
        h = Math.max(h, Math.abs(corner.y));
      }
      camera.zoom = Math.min(width / w, height / h) * 0.86;
    }
    if (view) {
      camera.position.set(...view.position);
      camera.zoom = view.zoom;
      center.set(...view.target);
    }
    orbit = new OrbitControls(camera, canvas);
    orbit.target.copy(center);
    orbit.minZoom = 0.05;
    orbit.maxZoom = 2048;
    orbit.update();
    orbit.addEventListener("change", draw);
    project();
  }
  const min: [number, number, number] = [0, 0, 0],
    max: [number, number, number] = [...size];
  if (!initial && !source.cells.some(Boolean)) {
    const axis = "xyz".indexOf(plane.axis);
    min[axis] = plane.layer;
    max[axis] = plane.layer + 1;
  }
  renderer.setDrawingBufferSize(width, height, window.devicePixelRatio);
  frame(initial?.projection ?? "iso", { min, max }, initial);
  const observer = new ResizeObserver(() => {
    const w = Math.max(1, canvas.clientWidth);
    const h = Math.max(1, canvas.clientHeight);
    if (width === w && height === h && renderer.getPixelRatio() === window.devicePixelRatio) return;
    if (camera instanceof OrthographicCamera)
      camera.zoom *= Math.min(w, h) / Math.min(width, height);
    width = w;
    height = h;
    renderer.setDrawingBufferSize(width, height, window.devicePixelRatio);
    project();
  });
  observer.observe(canvas);
  return {
    frame,
    capture: (): CameraView => ({
      projection,
      position: camera.position.toArray(),
      target: orbit.target.toArray(),
      zoom: camera.zoom,
    }),
    navigating(enabled: boolean) {
      orbit.enabled = enabled;
    },
    mark(cell?: VoxelPoint, invalid = false) {
      if (!cell && !marker.visible) return;
      marker.visible = !!cell;
      if (cell) marker.position.set(cell[0] + 0.5, cell[1] + 0.5, cell[2] + 0.5);
      marker.material.color.setHex(invalid ? canvasColor.danger : canvasColor.mark);
      invalidate();
    },
    pick(
      event: PointerEvent,
      source: VoxelGrid,
      plane: Plane,
      flat?: { axis: VoxelAxis; layer: number },
    ): Pick | undefined {
      const rect = canvas.getBoundingClientRect();
      ray.setFromCamera(
        new Vector2(
          ((event.clientX - rect.left) / width) * 2 - 1,
          1 - ((event.clientY - rect.top) / height) * 2,
        ),
        camera,
      );
      const origin = ray.ray.origin.toArray(),
        direction = ray.ray.direction.toArray();
      const hit = flat || plane.lock ? undefined : pickVoxel(source, origin, direction);
      if (hit) return { cell: hit.cell, hit };
      const { layer, axis } = flat ?? plane;
      const cell = voxelPlane(origin, direction, axis, layer, {
        min: [0, 0, 0],
        max: source.doc.size,
      });
      if (!cell) return;
      return { cell };
    },
    plane(next: Plane, size: VoxelPoint) {
      grid.geometry.dispose();
      grid.geometry = planeLines(size, next);
      grid.visible = next.grid;
      invalidate();
    },
    surface(surface: Surface | undefined, source: VoxelGrid) {
      if (!surface && !wire.visible) return;
      wire.geometry.dispose();
      wire.geometry = new BufferGeometry();
      wire.visible = !!surface;
      if (surface) {
        wire.geometry.setAttribute("position", new BufferAttribute(surface.positions, 3));
        wire.geometry.setIndex(new BufferAttribute(surface.indices, 1));
        wire.scale.setScalar(1 / source.doc.cellSize);
        wire.position.set(...source.doc.pivot);
      }
      draw();
    },
    display(
      source: VoxelGrid,
      finish: Finish,
      selection: Uint8Array | undefined,
      highlight?: ArrayLike<number>,
    ) {
      const indices = exposed(source);
      const material = finish === "shaded" ? lit : basic;
      if (!model || indices.length > model.instanceMatrix.count) {
        if (model) {
          scene.remove(model);
          model.dispose();
          box.dispose();
        }
        const capacity = Math.min(
          source.cells.length,
          Math.max(64, Math.ceil(indices.length * 1.25)),
        );
        contacts = new InstancedBufferAttribute(new Uint8Array(capacity), 1);
        box.setAttribute("contactMask", contacts);
        model = new InstancedMesh(box, material, capacity);
        // The entire editable grid is a single draw. Picking uses the lattice directly.
        model.frustumCulled = false;
        scene.add(model);
      }
      model.material = material;
      model.count = indices.length;
      const [width, height] = source.doc.size;
      const mask = finish === "shaded" || finish === "raw" ? voxelCreases(source) : undefined;
      const colors = source.swatches.map((id) => new Color(voxelColor(source.doc.palette[id]!)));
      const matrix = new Matrix4(),
        color = new Color();
      const accent = new Color(canvasColor.accent);
      for (let slot = 0; slot < indices.length; slot++) {
        const i = indices[slot]!;
        const x = i % width,
          y = Math.floor(i / width) % height,
          z = Math.floor(i / (width * height));
        model.setMatrixAt(slot, matrix.makeTranslation(x + 0.5, y + 0.5, z + 0.5));
        color.copy(colors[source.cells[i]! - 1]!);
        if (finish === "silhouette") color.setHex(0x596379);
        if (highlight?.[i]) color.setHSL((highlight[i]! * 0.618) % 1, 0.67, 0.58);
        if (selection?.[i]) color.lerp(accent, 0.65);
        model.setColorAt(slot, color);
        contacts.setX(slot, mask?.[i] ?? 0);
      }
      model.instanceMatrix.needsUpdate = true;
      if (model.instanceColor) model.instanceColor.needsUpdate = true;
      contacts.needsUpdate = true;
      draw();
    },
    dispose() {
      observer.disconnect();
      if (frameRequest) window.cancelAnimationFrame(frameRequest);
      orbit.dispose();
      model?.dispose();
      for (const object of [marker, grid, wire]) {
        object.geometry.dispose();
        object.material.dispose();
      }
      box.dispose();
      basic.dispose();
      lit.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
export type VoxelScene = ReturnType<typeof createScene>;
