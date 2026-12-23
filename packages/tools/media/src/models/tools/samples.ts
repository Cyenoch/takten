import {
  motionOrder,
  motionSampleTimes,
  sampleMotion,
  type MotionDocument,
  type MotionGrid,
  type MotionPose,
  type MotionVector,
} from "@takten/animation/motion";
import { dataEqual } from "@takten/commands";
import type { overlapProbe } from "./overlap";
import { affine3D, type Affine3D } from "@takten/math";
import type { Args } from "./requests";

type Preview = Args<"motion.preview">;
type Take = { doc: MotionDocument; clip: string; grid?: MotionGrid };
const position = (m: Affine3D): MotionVector => [m.m03, m.m13, m.m23];
const distance = (a: readonly number[], b: readonly number[]) =>
  Math.sqrt(a.reduce((n, v, i) => n + (v - b[i]!) ** 2, 0));

function at(take: Take, time: number) {
  const { doc, clip, grid } = take;
  const end = doc.clips[clip]!.duration;
  return sampleMotion(doc, clip, time > end && Math.fround(time) === end ? end : time, grid);
}

function peak() {
  return { value: 0, time: 0, id: "" };
}
function observe(max: ReturnType<typeof peak>, value: number, time: number, id: string) {
  if (!max.id || value > max.value) Object.assign(max, { value, time, id });
}
function errors() {
  return {
    position: peak(),
    translation: peak(),
    rotationDegrees: peak(),
    scale: peak(),
    socket: peak(),
  };
}
function deliveryTolerance(measured: ReturnType<typeof errors>) {
  const thresholds = {
    position: 0.0001,
    translation: 0.0001,
    rotationDegrees: 0.05,
    scale: 0.00001,
    socket: 0.0001,
  };
  const passed = (Object.keys(thresholds) as (keyof typeof thresholds)[]).every(
    (key) => measured[key].value <= thresholds[key],
  );
  return { thresholds, passed };
}
function compare(
  limits: ReturnType<typeof errors>,
  first: MotionPose,
  second: MotionPose,
  ids: readonly string[],
  sockets: readonly string[],
  time: number,
  map: Record<string, string>,
) {
  for (const id of ids) {
    const other = map[id] ?? id;
    const a = first.local[id]!,
      b = second.local[other]!;
    observe(
      limits.position,
      distance(position(first.world[id]!), position(second.world[other]!)),
      time,
      id,
    );
    observe(limits.translation, distance(a.translation, b.translation), time, id);
    const norm = (r: readonly number[]) => Math.sqrt(r.reduce((sum, c) => sum + c * c, 0));
    const dot =
      a.rotation.reduce((v, c, i) => v + c * b.rotation[i]!, 0) /
      (norm(a.rotation) * norm(b.rotation));
    observe(
      limits.rotationDegrees,
      (2 * Math.acos(Math.min(1, Math.abs(dot))) * 180) / Math.PI,
      time,
      id,
    );
    observe(limits.scale, distance(a.scale, b.scale), time, id);
  }
  for (const id of sockets)
    observe(
      limits.socket,
      distance(position(first.sockets[id]!), position(second.sockets[id]!)),
      time,
      id,
    );
}

function sampleDetails(
  pose: MotionPose,
  targets: readonly string[],
  sockets: readonly string[],
  map: Record<string, string>,
) {
  return {
    targets: Object.fromEntries(
      targets.flatMap((id) => {
        const key = map[id] ?? id;
        return pose.world[key] ? [[id, { local: pose.local[key], world: pose.world[key] }]] : [];
      }),
    ),
    socketTransforms: Object.fromEntries(
      sockets.flatMap((id) => (pose.sockets[id] ? [[id, pose.sockets[id]]] : [])),
    ),
    sockets: Object.fromEntries(
      sockets.flatMap((id) => (pose.sockets[id] ? [[id, position(pose.sockets[id]!)]] : [])),
    ),
  };
}

function contactChecks(
  contacts: Preview["contacts"],
  doc: MotionDocument,
  map: Record<string, string> = {},
) {
  return (contacts ?? []).flatMap(
    ({
      socket,
      from,
      to,
      point,
      support,
      normal = [0, 1, 0],
      rotation,
      maxDistance: threshold,
    }) => {
      if (!Object.hasOwn(doc.sockets, socket)) return [];
      const maxDistance = peak(),
        horizontal = peak(),
        height = peak(),
        speed = peak(),
        rotationDegrees = peak();
      const length = Math.sqrt(normal.reduce((v, n) => v + n * n, 0));
      if (!length) throw new Error("[INVALID_INPUT] Zero contact normal for " + socket);
      const desired =
        rotation &&
        affine3D.normalizeRotation({
          qx: rotation[0],
          qy: rotation[1],
          qz: rotation[2],
          qw: rotation[3],
        });
      let origin = point;
      let previous: { time: number; point: MotionVector } | undefined;
      let count = 0;
      return [
        {
          measure(time: number, pose: MotionPose) {
            if (time < from || time > to) return;
            count++;
            let world = pose.sockets[socket]!;
            if (support) {
              const frame = pose.world[map[support] ?? support];
              if (!frame) throw new Error("[INVALID_INPUT] Unknown support target " + support);
              const inverse = affine3D.invert(affine3D.identity(), frame);
              world = affine3D.multiply(inverse, inverse, world);
            }
            const p = position(world);
            origin ??= p;
            const delta = distance(p, origin);
            const vertical = p.reduce((v, n, i) => v + (n - origin![i]!) * normal[i]!, 0) / length;
            observe(maxDistance, delta, time, socket);
            observe(
              horizontal,
              Math.sqrt(Math.max(0, delta * delta - vertical * vertical)),
              time,
              socket,
            );
            observe(height, Math.abs(vertical), time, socket);
            if (previous)
              observe(speed, distance(previous.point, p) / (time - previous.time), time, socket);
            previous = { time, point: p };
            if (desired) {
              const { qx, qy, qz, qw } = affine3D.decompose(world);
              const dot = qx * desired.qx + qy * desired.qy + qz * desired.qz + qw * desired.qw;
              observe(
                rotationDegrees,
                (2 * Math.acos(Math.min(1, Math.abs(dot))) * 180) / Math.PI,
                time,
                socket,
              );
            }
          },
          report: () => ({
            socket,
            from,
            to,
            point: origin,
            support,
            normal,
            count,
            maxDistance,
            horizontal,
            height,
            speed,
            ...(desired && { rotationDegrees }),
            ...(threshold !== undefined && {
              threshold,
              passed: count > 0 && maxDistance.value <= threshold,
            }),
          }),
        },
      ];
    },
  );
}

function seamVelocity(take: Take, times: number[], sockets: string[]) {
  if (times.length < 3) return;
  const a = times[0]!,
    b = times[1]!,
    c = times.at(-2)!,
    d = times.at(-1)!;
  const poses = [a, b, c, d].map((time) => at(take, time));
  const result = peak();
  for (const id of sockets) {
    const [first, second, penultimate, last] = poses.map((pose) => position(pose.sockets[id]!));
    const left = last!.map((v, i) => (v - penultimate![i]!) / (d - c));
    const right = second!.map((v, i) => (v - first![i]!) / (b - a));
    observe(result, distance(left, right), d, id);
  }
  return result.id
    ? {
        ...result,
        units: "m/s",
        intervals: [
          [a, b],
          [c, d],
        ],
      }
    : undefined;
}
export async function measurePoses(
  args: Preview,
  source: Take,
  delivered: Take,
  map: Record<string, string>,
  base: Take | undefined,
  signal: AbortSignal,
  probes?: { source: ReturnType<typeof overlapProbe>; delivered: ReturnType<typeof overlapProbe> },
) {
  const clip = source.doc.clips[source.clip]!;
  const { from = 0, to = clip.duration, rate = 60, times = [from, to] } = args;
  const all = motionOrder(source.doc.rig);
  const targets = args.targets ?? all.slice(0, 8);
  const sockets = args.sockets ?? Object.keys(source.doc.sockets).slice(0, 8);
  for (const target of targets)
    if (!all.includes(target)) throw new Error("[INVALID_INPUT] Unknown target " + target);
  const requested = [...times];
  for (const contact of args.contacts ?? []) {
    if (contact.to < contact.from)
      throw new Error("[INVALID_INPUT] Invalid interval for " + contact.socket);
    requested.push(contact.from, contact.to);
  }
  for (const socket of [...sockets, ...(args.contacts ?? []).map((c) => c.socket)])
    if (!Object.hasOwn(source.doc.sockets, socket))
      throw new Error("[INVALID_INPUT] Unknown socket " + socket);
  const contacts = contactChecks(args.contacts, source.doc);
  const previous = base ? contactChecks(args.contacts, base.doc) : [];
  const portable = contactChecks(args.contacts, delivered.doc, map);
  const outputClip = delivered.doc.clips[delivered.clip]!;
  const grid = motionSampleTimes(clip, requested, rate, from, to);
  const union = new Set(grid);
  for (const other of [outputClip, base?.doc.clips[base.clip]]) {
    if (!other || other.duration < from) continue;
    for (const t of motionSampleTimes(other, [], rate, from, Math.min(to, other.duration)))
      union.add(t);
  }
  if (union.size > 2048) throw new Error("[LIMIT] More than 2048 samples. Narrow from and to.");
  const ordered = [...union].sort((a, b) => a - b);
  const samples = [];
  const changed = new Set<string>(),
    inherited = new Set<string>();
  const deliveryError = errors(),
    endpointError = errors();
  const start = at(source, from);
  const allSockets = Object.keys(source.doc.sockets);
  for (const [index, time] of ordered.entries()) {
    if (index > 0 && index % 64 === 0) await Bun.sleep(0);
    signal.throwIfAborted();
    const pose = at(source, time);
    const decoded = at(delivered, time);
    const before = base && time <= base.doc.clips[base.clip]!.duration ? at(base, time) : undefined;
    compare(deliveryError, pose, decoded, all, allSockets, time, map);
    if (time === to) compare(endpointError, start, pose, all, allSockets, time, {});
    for (const c of contacts) c.measure(time, pose);
    for (const c of portable) c.measure(time, decoded);
    if (before) {
      for (const c of previous) c.measure(time, before);
      for (const id of all) {
        if (!dataEqual(before.local[id], pose.local[id])) changed.add(id);
        else if (!dataEqual({ ...before.world[id] }, { ...pose.world[id] })) inherited.add(id);
      }
    }
    if (times.includes(time)) {
      probes?.source.measure(time, pose);
      probes?.delivered.measure(time, decoded);
      samples.push({
        time,
        ...(before && { before: sampleDetails(before, targets, sockets, {}) }),
        source: sampleDetails(pose, targets, sockets, {}),
        delivered: sampleDetails(decoded, targets, sockets, map),
      });
    }
  }
  return {
    samples,
    overlap: probes?.source.report(),
    deliveredOverlap: probes?.delivered.report(),
    seamVelocity:
      from === 0 && to === clip.duration ? seamVelocity(source, ordered, allSockets) : undefined,
    changedTargets: [...changed],
    inheritedTargets: [...inherited].filter((id) => !changed.has(id)),
    deliveryError,
    deliveryTolerance: deliveryTolerance(deliveryError),
    endpointError,
    loop: from === 0 && to === clip.duration,
    contacts: {
      source: contacts.map((c) => c.report()),
      before: previous.map((c) => c.report()),
      delivered: portable.map((c) => c.report()),
    },
    coverage: {
      from,
      to,
      rate,
      count: ordered.length,
      requested: times,
      targets: targets.length,
      totalTargets: all.length,
      sockets: sockets.length,
      totalSockets: allSockets.length,
      unchecked: "Between sampled times. Cell overlap is checked only at requested voxel frames.",
    },
  };
}
