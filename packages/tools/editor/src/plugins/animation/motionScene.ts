import type {
  MotionPose,
  MotionRig,
  MotionTransform,
  MotionVector,
} from "@takten/animation/motion";
import { affine3D, type Affine3D, type Pose3D } from "@takten/math";
import {
  AxesHelper,
  Box3,
  BufferGeometry,
  DirectionalLight,
  Group,
  HemisphereLight,
  Line,
  LineBasicMaterial,
  LineSegments,
  Mesh,
  MeshBasicMaterial,
  Object3D,
  PerspectiveCamera,
  Quaternion,
  Raycaster,
  Scene,
  SphereGeometry,
  Vector2,
  Vector3,
  WebGLRenderer,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import {
  TransformControls,
  type TransformControlsMode,
} from "three/addons/controls/TransformControls.js";
import { placeProxy, poseFromProxy, type Space } from "../../client/viewport/spatialTransform";
import { matrix, type MotionAsset } from "./motionAssets";

export function localPose(t: MotionTransform): Pose3D {
  const [x, y, z] = t.translation,
    [qx, qy, qz, qw] = t.rotation,
    [scaleX, scaleY, scaleZ] = t.scale;
  return { x, y, z, qx, qy, qz, qw, scaleX, scaleY, scaleZ };
}
export function modelPoint(m: Affine3D): MotionVector {
  return [m.m03, m.m13, m.m23];
}
function point(m: Affine3D) {
  return new Vector3(m.m03, m.m13, m.m23);
}

export interface SceneState {
  revision: string;
  rig: MotionRig;
  scene: string;
  rest: MotionPose;
  pose: MotionPose;
  selected: string;
  selection: string[];
  part: string;
  mode: TransformControlsMode | null;
  goal?: MotionVector | undefined;
  pole?: MotionVector | undefined;
  space: Space;
  xray: boolean;
  isolate: boolean;
  ghosts: MotionPose[];
  path: MotionVector[];
  socket: string;
  pick(id: string, extend?: boolean): void;
  pickPart(part: string): void;
  change(next: Map<string, Pose3D>, accept: boolean): void;
  cancel(): void;
  report(message: string): void;
}

function bindProxy(state: SceneState, proxy: Object3D) {
  const { rig, pose, selected, space, goal } = state;
  const nodes = rig.kind === "imported" ? rig.targets : rig.joints;
  const rotation = new Quaternion();
  const parent = nodes[selected]!.parent;
  const local = localPose(pose.local[selected]!);
  if (goal) {
    const [x, y, z] = goal;
    return placeProxy(proxy, { ...local, x, y, z }, affine3D.identity(), "world");
  }
  for (let id = parent; id; id = nodes[id]!.parent) {
    rotation.premultiply(new Quaternion().fromArray(pose.local[id]!.rotation));
  }
  return placeProxy(
    proxy,
    local,
    parent ? pose.world[parent]! : affine3D.identity(),
    space,
    rotation,
  );
}

export function motionScene(canvas: HTMLCanvasElement) {
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true });
  const scene = new Scene();
  const camera = new PerspectiveCamera(36, 1, 0.001, 10000);
  const proxy = new Object3D();
  const handles = new TransformControls(camera, canvas);
  handles.setSize(0.7);
  const orbit = new OrbitControls(camera, canvas);
  const sun = new DirectionalLight(0xfff5ed, 2.2);
  sun.position.set(3, 6, 4);
  const axes = new AxesHelper(1);
  const attachment = new AxesHelper(1);
  const joints = new Group();
  const sphere = new SphereGeometry(1, 12, 8);
  const joint = new MeshBasicMaterial({ color: 0x7eddfa });
  const focus = new MeshBasicMaterial({ color: 0xffb545 });
  const markers = new Map<string, Mesh>();
  function line(color: number, opacity: number) {
    return new LineBasicMaterial({
      color,
      transparent: true,
      opacity,
      depthTest: false,
      depthWrite: false,
    });
  }
  const links = new LineSegments(new BufferGeometry(), line(0x4ca8ee, 0.95));
  const neighbors = new LineSegments(new BufferGeometry(), line(0xc899ff, 0.6));
  const trail = new Line(new BufferGeometry(), line(0xffad49, 0.95));
  for (const object of [links, neighbors, trail]) {
    object.frustumCulled = false;
    object.renderOrder = 2;
  }
  scene.add(
    new HemisphereLight(0xffffff, 0xaaaac9, 1.8),
    sun,
    proxy,
    handles.getHelper(),
    axes,
    attachment,
    joints,
    links,
    neighbors,
    trail,
  );
  let state: SceneState;
  let model: MotionAsset | undefined;
  let equipment: MotionAsset | undefined;
  let radius = 1;
  let drag:
    | {
        state: SceneState;
        start: ReturnType<typeof bindProxy>;
        others: Map<string, ReturnType<typeof bindProxy>>;
        next?: Map<string, Pose3D>;
      }
    | undefined;
  let press: PointerEvent | undefined;
  const controller = new AbortController();
  const { signal } = controller;
  const viewport = new Vector2();
  const draw = () => {
    if (viewport.x) renderer.render(scene, camera);
  };
  const resize = () => {
    const { clientWidth: w, clientHeight: h } = canvas;
    if (!w || !h) return;
    const ratio = Math.min(2, canvas.ownerDocument.defaultView!.devicePixelRatio);
    if (viewport.x === w && viewport.y === h && renderer.getPixelRatio() === ratio) return;
    const firstSize = viewport.x === 0;
    viewport.set(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setDrawingBufferSize(w, h, ratio);
    if (firstSize && model) frame();
    else draw();
  };
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  function frame(selected = false) {
    if (!model || !viewport.x) return;
    const box = new Box3().setFromObject(model.root, true);
    if (equipment?.root.visible) box.expandByObject(equipment.root, true);
    const center = box.getCenter(new Vector3());
    radius = Math.max(box.getSize(new Vector3()).length() / 2, 0.01);
    const current = selected && state.pose.world[state.selected];
    if (current) center.copy(point(current));
    orbit.target.copy(center);
    const direction = current ? camera.position.clone().sub(center) : new Vector3(1, 0.45, 1.7);
    camera.position
      .copy(center)
      .addScaledVector(
        direction.normalize(),
        (radius * (current ? 1.45 : 3.9)) / Math.min(1, camera.aspect),
      );
    camera.near = radius / 1000;
    camera.far = radius * 1000;
    camera.updateProjectionMatrix();
    orbit.update();
    draw();
  }
  const cancel = () => {
    press = undefined;
    const before = drag;
    drag = undefined;
    if (handles.dragging) handles.pointerUp(null);
    orbit.enabled = true;
    before?.state.cancel();
    return !!before;
  };
  handles.addEventListener("mouseDown", () => {
    press = undefined;
    orbit.enabled = false;
    const others = new Map<string, ReturnType<typeof bindProxy>>();
    if (!state.goal)
      for (const selected of state.selection) {
        if (selected === state.selected) continue;
        others.set(selected, bindProxy({ ...state, selected }, new Object3D()));
      }
    drag = { state, start: bindProxy(state, proxy), others };
  });
  handles.addEventListener("objectChange", () => {
    if (!drag) return;
    try {
      const { start, state, others } = drag;
      drag.next = new Map([[state.selected, poseFromProxy(start, proxy, handles.mode)]]);
      if (others.size) {
        const movement = proxy.position.clone().sub(start.origin);
        const turn = start.orientation.clone().invert().multiply(proxy.quaternion);
        const handle = new Object3D();
        for (const [id, before] of others) {
          handle.position.copy(before.origin).add(movement);
          handle.quaternion.copy(before.orientation).multiply(turn);
          handle.scale.copy(proxy.scale);
          drag.next.set(id, poseFromProxy(before, handle, handles.mode));
        }
      }
      // Translation is a shared model-space displacement. Descendants already inherit it.
      if (handles.mode === "translate" && others.size) {
        const nodes = state.rig.kind === "imported" ? state.rig.targets : state.rig.joints;
        for (const id of state.selection) {
          for (let parent = nodes[id]!.parent; parent; parent = nodes[parent]!.parent) {
            if (state.selection.includes(parent)) {
              drag.next.delete(id);
              break;
            }
          }
        }
      }
      drag.state.change(drag.next, false);
    } catch (error) {
      cancel();
      state.report(state.selected + " · " + String(error) + " · Try local axes");
    }
  });
  handles.addEventListener("mouseUp", () => {
    const before = drag;
    drag = undefined;
    orbit.enabled = true;
    if (before?.next) before.state.change(before.next, true);
  });
  orbit.addEventListener("change", draw);
  handles.addEventListener("change", draw);
  canvas.addEventListener(
    "pointerdown",
    (event) => {
      canvas.focus();
      press = event.button === 0 && event.isPrimary ? event : undefined;
    },
    { capture: true, signal },
  );
  canvas.addEventListener(
    "pointerup",
    (event) => {
      if (
        !press ||
        press.pointerId !== event.pointerId ||
        Math.hypot(press.clientX - event.clientX, press.clientY - event.clientY) > 4
      )
        return;
      press = undefined;
      const bounds = canvas.getBoundingClientRect();
      const mouse = new Vector2(
        (2 * (event.clientX - bounds.left)) / bounds.width - 1,
        1 - (2 * (event.clientY - bounds.top)) / bounds.height,
      );
      const ray = new Raycaster();
      ray.setFromCamera(mouse, camera);
      const hit = ray.intersectObjects(
        joints.children.filter((object) => object.visible),
        false,
      )[0];
      const surface = model && ray.intersectObject(model.root, true)[0];
      if (hit && (state.xray || !surface || surface.distance >= hit.distance))
        state.pick(hit.object.name, event.shiftKey || event.metaKey || event.ctrlKey);
      else if (surface && state.rig.kind !== "imported") state.pickPart(surface.object.name);
    },
    { signal },
  );
  for (const event of ["pointercancel", "lostpointercapture"])
    canvas.addEventListener(event, cancel, { signal });
  canvas.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape" && cancel()) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    { signal },
  );
  canvas.ownerDocument.defaultView!.addEventListener("blur", cancel, { signal });

  function update(next: SceneState) {
    if (
      drag &&
      (drag.state.revision !== next.revision ||
        drag.state.selected !== next.selected ||
        drag.state.mode !== next.mode)
    )
      cancel();
    state = next;
    const { pose, rig, rest, selected, xray, mode, goal, part } = state;
    model?.apply(pose, rig, rest, part);
    const nodes = rig.kind === "imported" ? rig.targets : rig.joints;
    const bones: Vector3[] = [],
      ghosts: Vector3[] = [];
    joint.depthTest = focus.depthTest = links.material.depthTest = !xray;
    for (const marker of markers.values()) marker.visible = false;
    for (const [id, node] of Object.entries(nodes)) {
      if (rig.kind === "imported" && !rig.targets[id]!.scenes.includes(state.scene)) continue;
      if (
        state.isolate &&
        !state.selection.includes(id) &&
        node.parent !== selected &&
        nodes[selected]?.parent !== id
      )
        continue;
      let marker = markers.get(id);
      if (!marker) {
        marker = new Mesh(sphere, joint);
        marker.renderOrder = 3;
        marker.name = id;
        markers.set(id, marker);
        joints.add(marker);
      }
      marker.material = state.selection.includes(id) ? focus : joint;
      marker.visible = true;
      marker.position.copy(point(pose.world[id]!));
      marker.scale.setScalar(radius * (id === selected ? 0.032 : 0.019));
      const parent = node.parent;
      if (parent) {
        bones.push(marker.position, point(pose.world[parent]!));
        for (const ghost of state.ghosts)
          ghosts.push(point(ghost.world[id]!), point(ghost.world[parent]!));
      }
    }
    if (goal && state.pole) bones.push(new Vector3(...goal), new Vector3(...state.pole));
    function plot(object: typeof links | typeof trail, points: Vector3[]) {
      const previous = object.geometry.getAttribute("position");
      if (previous && previous.count !== points.length) {
        object.geometry.dispose();
        object.geometry = new BufferGeometry();
      }
      object.visible = points.length > 1;
      if (object.visible) object.geometry.setFromPoints(points);
    }
    plot(links, bones);
    plot(neighbors, ghosts);
    plot(
      trail,
      state.path.map((p) => new Vector3(...p)),
    );
    function orient(helper: AxesHelper, transform: Affine3D | undefined) {
      helper.visible = !!transform;
      if (!transform) return;
      matrix(transform).decompose(helper.position, helper.quaternion, helper.scale);
      helper.scale.setScalar(radius * 0.19);
    }
    orient(axes, pose.world[selected]);
    const socket = pose.sockets[state.socket];
    orient(attachment, socket);
    if (equipment) {
      equipment.root.visible = !!socket;
      if (socket) {
        equipment.root.matrixAutoUpdate = false;
        equipment.root.matrix.copy(matrix(socket));
        equipment.root.updateMatrixWorld(true);
      }
    }
    if (!drag) {
      if (!mode || !pose.local[selected]) handles.detach();
      else {
        handles.setMode(mode);
        handles.setSpace(goal ? "world" : state.space);
        bindProxy(state, proxy);
        handles.attach(proxy);
      }
    }
    draw();
  }
  return {
    update,
    frame,
    cancel,
    attach(asset?: MotionAsset) {
      if (equipment) {
        scene.remove(equipment.root);
        equipment.dispose();
      }
      equipment = asset;
      if (asset) scene.add(asset.root);
      update(state);
      if (asset) frame();
    },
    replace(asset: MotionAsset) {
      const previous = model;
      if (previous) scene.remove(previous.root);
      model = asset;
      scene.add(asset.root);
      previous?.dispose();
      frame();
      update(state);
    },
    dispose() {
      controller.abort();
      observer.disconnect();
      handles.dispose();
      orbit.dispose();
      model?.dispose();
      equipment?.dispose();
      sphere.dispose();
      joint.dispose();
      focus.dispose();
      axes.dispose();
      attachment.dispose();
      for (const object of [links, neighbors, trail]) {
        object.geometry.dispose();
        object.material.dispose();
      }
      renderer.dispose();
      // This workspace owns its canvas. Release the context's internal textures and
      // framebuffers even if a closed dialog is still reachable from the UI.
      renderer.forceContextLoss();
    },
  };
}
