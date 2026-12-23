import { MAX_YAW_WORK } from "./modelRoot";
import type { ModelBindingData, ModelNodeData, ModelTransform } from "./modelData";

export function validateModelBinding(
  { source, scene, take, mask, rootMotion, yaw }: ModelBindingData,
  fail: (field: string, reason: string) => never,
): void {
  if (!source || !scene?.name || !scene.nodes?.length || !take?.name || !take.channels?.length)
    fail("source", "incomplete model binding");
  if (!(take.duration > 0 && Number.isFinite(take.duration)))
    fail("clip", "expected a positive duration");
  const nodes = new Map<number, ModelNodeData>();
  const ids = new Set<string>();
  const checkTransform = (value: ModelTransform, id: string) => {
    const { translation, rotation, scale } = value;
    if (
      translation?.length !== 3 ||
      rotation?.length !== 4 ||
      scale?.length !== 3 ||
      !translation.every(Number.isFinite) ||
      !scale.every(Number.isFinite) ||
      !rotation.every(Number.isFinite) ||
      Math.abs(rotation.reduce((sum, v) => sum + v * v, 0) - 1) > 1e-3
    )
      fail("scene", `invalid transform on "${id}"`);
  };
  for (const node of scene.nodes) {
    const { id, index, parent } = node;
    if (
      !id ||
      ids.has(id) ||
      !Number.isInteger(index) ||
      index < 0 ||
      nodes.has(index) ||
      (parent !== -1 && !nodes.has(parent))
    )
      fail("scene", `duplicate or unordered node "${id}" (${index})`);
    checkTransform(node, id);
    if (node.weights && !node.weights.every(Number.isFinite))
      fail("scene", `invalid morph weights on "${id}"`);
    nodes.set(index, node);
    ids.add(id);
  }
  const sockets = new Set<string>();
  for (const socket of scene.sockets ?? []) {
    if (!socket.id || sockets.has(socket.id) || !nodes.has(socket.node))
      fail("scene", `invalid socket "${socket.id}"`);
    sockets.add(socket.id);
    checkTransform(socket, socket.id);
  }
  if (mask && (!mask.length || mask.some((index) => !nodes.has(index))))
    fail("mask", "unknown or empty selection");
  const channels = new Set<string>();
  const scaled = new Set<number>();
  for (const { node, path, interpolation, times, values } of take.channels) {
    const target =
      nodes.get(node) ?? fail("clip", `${take.name}: node ${node} outside scene "${scene.name}"`);
    const key = `${target.id}.${path}`;
    const width = path === "weights" ? target.weights?.length : path === "rotation" ? 4 : 3;
    const cubic = interpolation === "CUBICSPLINE";
    if (
      !width ||
      channels.has(key) ||
      !["translation", "rotation", "scale", "weights"].includes(path) ||
      !["STEP", "LINEAR", "CUBICSPLINE"].includes(interpolation) ||
      times.length < (cubic ? 2 : 1) ||
      times.some(
        (time, i) =>
          !Number.isFinite(time) ||
          time < 0 ||
          time > take.duration ||
          (i > 0 && time <= times[i - 1]!),
      ) ||
      values.length !== times.length * width * (cubic ? 3 : 1) ||
      !values.every(Number.isFinite)
    )
      fail("clip", `${take.name}: invalid channel "${key}"`);
    channels.add(key);
    if (
      path === "scale" &&
      values.some((value, index) => value !== (cubic && Math.floor(index / 3) % 3 !== 1 ? 0 : 1))
    )
      scaled.add(node);
    if (path === "rotation")
      for (let i = cubic ? 4 : 0; i < values.length; i += cubic ? 12 : 4) {
        const norm =
          values[i]! ** 2 + values[i + 1]! ** 2 + values[i + 2]! ** 2 + values[i + 3]! ** 2;
        if (Math.abs(norm - 1) > 1e-3) fail("clip", `${key}: expected unit quaternion`);
      }
  }
  if (yaw && !rootMotion?.yaw) fail("rootMotion", "unexpected yaw table");
  if (rootMotion) {
    const axes = [rootMotion.x, rootMotion.y, rootMotion.z, rootMotion.yaw];
    if (!axes.includes(true) || axes.some((v) => v !== undefined && typeof v !== "boolean"))
      fail("rootMotion", "select a translation axis or yaw");
    const root =
      scene.nodes.find((node) => node.id === rootMotion.node) ??
      fail("rootMotion", `unknown root "${rootMotion.node}"`);
    if (mask && !mask.includes(root.index)) fail("rootMotion", `"${root.id}" outside mask`);
    let depth = 0;
    for (let node: ModelNodeData | undefined = root; node; node = nodes.get(node.parent)) {
      depth++;
      if (node.scale.some((v) => v !== 1) || scaled.has(node.index))
        fail("rootMotion", `"${node.id}" requires a rigid extraction frame`);
    }
    if (yaw) {
      const { times, turns } = yaw;
      if (
        !Array.isArray(times) ||
        !Array.isArray(turns) ||
        times.length !== turns.length ||
        times.length * depth > MAX_YAW_WORK ||
        times[0] !== 0 ||
        turns[0] !== 0 ||
        times.some(
          (t, i) => !Number.isFinite(t) || t > take.duration || (i > 0 && t <= times[i - 1]!),
        ) ||
        !turns.every(Number.isFinite)
      )
        fail("rootMotion", "invalid yaw table");
    }
  }
}
