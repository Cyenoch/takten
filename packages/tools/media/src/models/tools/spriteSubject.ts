import { sampleMotion, restMotion, type MotionPose } from "@takten/animation/motion";
import { modelClipTime } from "@takten/graphics3d";
import type { LoadedAuthoring } from "@takten/build";
import { affine3D, detCos, detSin, type Affine3D } from "@takten/math";
import { authoredTransform3D, buildResolvedScene, resolveDocument } from "@takten/scene";
import { motionGeometry } from "../evidence/motion";
import type { Draw } from "../evidence/raster";
import { openMotion } from "../motion";
import { deliver } from "./delivery";
import { resolveInput, type ModelInput, type Selection } from "./input";
import { remap } from "./motion";
import { supplied } from "./rig";
import type { Args } from "./requests";

export type Bake = Args<"motion.bake">;
export type Action = Bake["recipe"]["actions"][number];
interface Playback {
  clip: string;
  speed: number;
  seconds: number;
  mode: "loop" | "clamp";
}
interface Part {
  id: string;
  model: string;
  scene?: string;
  transform: Affine3D;
  attachment?: {
    actor: string;
    socket: string;
    first?: Playback;
    second?: Playback;
    weight: number;
  };
}
function placements(
  { documents, input }: Selection,
  { placement }: Bake,
  { registry }: LoadedAuthoring,
): Part[] {
  if (!placement) return [{ id: input.model, model: input.model, transform: affine3D.identity() }];
  const { file, actor, attachments } = placement;
  if (!documents.has(file)) throw new Error("placement.file: missing " + file);
  const resolved = resolveDocument(documents, registry, file);
  const scene = buildResolvedScene(resolved, registry, true);
  const selected = new Set([actor, ...attachments]);
  if (selected.size !== attachments.length + 1)
    throw new Error(file + ": duplicate attachment or cycle at " + actor);
  const ordered = new Map<string, Part>();
  const visiting = new Set<string>();
  function add(id: string) {
    const path = file + "#" + id;
    if (visiting.has(id)) throw new Error(path + ".SocketAttachment3D.actor: cyclic attachment");
    if (ordered.has(id)) return;
    visiting.add(id);
    const entity = resolved.entities.get(id);
    if (!entity || !selected.has(id)) throw new Error(path + ": missing or unreviewed placement");
    const {
      Model3D: model,
      Transform3D,
      SocketAttachment3D: binding,
      ModelAnimation3D: playback,
    } = { ...entity.components, ...entity.presentation };
    if (!Transform3D || typeof model?.source !== "string")
      throw new Error(path + ": expected Transform3D and Model3D.source");
    if (id === actor && model.source !== input.model)
      throw new Error(path + ".Model3D.source: expected " + input.model);
    const transform = authoredTransform3D(
      scene,
      scene.entities.findIndex((e) => e.id === id),
    );
    const part: Part = {
      id,
      model: model.source,
      transform,
      ...(model.scene && { scene: String(model.scene) }),
    };
    if (binding) {
      if (id === actor)
        throw new Error(
          path + ".SocketAttachment3D.actor: select the root actor of the attachment chain",
        );
      const { actor: parent, socket } = binding;
      if (typeof parent !== "string" || typeof socket !== "string" || !socket)
        throw new Error(path + ".SocketAttachment3D: missing actor or socket");
      for (let parentId = entity.parent; parentId;) {
        const ancestor = resolved.entities.get(parentId)!;
        if (ancestor.components.Transform3D || ancestor.presentation?.Transform3D)
          throw new Error(path + ": spatial parent conflicts with socket");
        parentId = ancestor.parent;
      }
      add(parent);
      function track(suffix: string): Playback {
        return {
          clip: String(playback!["clip" + suffix]),
          speed:
            playback!["playing" + suffix] === false ? 0 : Number(playback!["speed" + suffix] ?? 1),
          seconds: Number(playback!["seconds" + suffix] ?? 0),
          mode: playback!["mode" + suffix] === "clamp" ? "clamp" : "loop",
        };
      }
      part.attachment = {
        actor: parent,
        socket,
        weight: Number(playback?.weight ?? 0),
        ...(playback?.clip && { first: track("") }),
        ...(playback?.clip2 && { second: track("2") }),
      };
    } else if (id !== actor)
      throw new Error(path + ".SocketAttachment3D: attachment must lead to " + actor);
    visiting.delete(id);
    ordered.set(id, part);
  }
  for (const id of selected) add(id);
  return [...ordered.values()];
}

async function prepare(input: ModelInput, signal: AbortSignal) {
  const output = await deliver(input, signal);
  const { inspection, document } = await openMotion(output.bytes, input.model);
  const { delivered, map } = input.motion
    ? remap(input.motion, inspection, "targets" in output ? output.targets : undefined)
    : { delivered: supplied(inspection), map: undefined };
  const draw = motionGeometry(document.getRoot(), inspection);
  const takes = new Map(Object.entries(input.motion?.clips ?? {}));
  for (const [name, clip] of Object.entries(inspection.clips)) {
    if (Object.values(input.motion?.clips ?? {}).some((c) => c.name === name)) continue;
    takes.set(takes.has(name) ? "supplied:" + name : name, clip);
  }
  function take(id: string, scene?: string) {
    const clip = takes.get(id);
    if (!clip)
      throw new Error(
        input.model +
          ".actions: unknown stable id " +
          id +
          ", choose " +
          [...takes.keys()].join(", "),
      );
    const selected = scene ?? clip.scene;
    const current = delivered.clips[clip.name]!;
    if (
      !inspection.scenes.includes(selected) ||
      current.tracks.some((t) => !inspection.targets[t.target]!.scenes.includes(selected))
    )
      throw new Error(input.model + ".scene: " + selected + " does not contain " + id);
    return { clip, scene: selected, current };
  }
  function motion(action: Action, scene?: string) {
    if (
      !takes.size &&
      action.id === "rest" &&
      action.samples === 1 &&
      action.loop &&
      !action.rootMotion
    )
      return { ...still(scene), duration: 1 };
    const { clip, current, scene: selected } = take(action.id, scene);
    const policy = action.rootMotion;
    const node = policy && (map?.[policy.node] ?? policy.node);
    const initial = node && sampleMotion(delivered, clip.name, 0).world[node];
    if (
      policy &&
      (!initial ||
        !node ||
        !inspection.targets[node]!.scenes.includes(selected) ||
        !(policy.x || policy.y || policy.z || policy.yaw))
    )
      throw new Error(action.id + ".rootMotion: expected a selected root and at least one axis");
    const extraction =
      policy && initial && node ? { policy: { ...policy, node }, initial } : undefined;
    return {
      duration: clip.duration,
      scene: selected,
      pose: (time: number) =>
        sampleMotion(
          delivered,
          clip.name,
          time > current.duration && Math.fround(time) === current.duration
            ? current.duration
            : time,
          undefined,
          extraction,
        ),
    };
  }
  function still(scene = inspection.defaultScene) {
    if (!inspection.scenes.includes(scene))
      throw new Error(input.model + ".scene: unknown " + scene);
    return { scene, pose: () => restMotion(delivered.rig, undefined, delivered.sockets) };
  }
  function attachment(
    { first, second, weight }: NonNullable<Part["attachment"]>,
    scene = inspection.defaultScene,
  ) {
    if (!first) return still(scene);
    function resolve(track: Playback) {
      const id = [...takes].find(([, clip]) => clip.name === track.clip)?.[0];
      if (!id) throw new Error(input.model + ".ModelAnimation3D: missing clip " + track.clip);
      const { current } = take(id, scene);
      return (time: number, blend?: Parameters<typeof sampleMotion>[5]) =>
        sampleMotion(
          delivered,
          track.clip,
          modelClipTime(track.seconds + track.speed * time, track.mode, current.duration),
          undefined,
          undefined,
          blend,
        );
    }
    const primary = resolve(first);
    const secondary = second && resolve(second);
    return {
      scene,
      pose: (time: number) =>
        primary(time, secondary ? { pose: secondary(time), weight } : undefined),
    };
  }
  return {
    draw,
    motion,
    attachment,
    hash: output.candidateHash,
    targets: input.motion?.sockets,
  };
}

export async function spriteSubject(selection: Selection, args: Bake, authoring: LoadedAuthoring) {
  const { signal, assetsFolder, root, data } = selection;
  const models = new Map<string, Awaited<ReturnType<typeof prepare>>>();
  type Prepared = Awaited<ReturnType<typeof prepare>>;
  const parts: {
    part: Part;
    prepared: Prepared;
    attached: ReturnType<Prepared["attachment"]> | undefined;
  }[] = [];
  for (const part of placements(selection, args, authoring)) {
    signal.throwIfAborted();
    let prepared = models.get(part.model);
    if (!prepared) {
      const input =
        part.model === selection.input.model
          ? selection.input
          : resolveInput(root, assetsFolder, data, part.model);
      prepared = await prepare(input, signal);
      models.set(part.model, prepared);
    }
    const attached = part.attachment && prepared.attachment(part.attachment, part.scene);
    parts.push({ part, prepared, attached });
  }
  const actor = parts[0]!;
  const actions = args.recipe.actions.map((action) =>
    actor.prepared.motion(action, actor.part.scene),
  );
  const subject = parts.map(({ part, prepared }) => ({ ...part, digest: prepared.hash }));
  const pivot = args.recipe.pivot ?? [0, 0, 0];
  const origin = affine3D.transformPoint({ x: 0, y: 0, z: 0 }, actor.part.transform, {
    x: pivot[0],
    y: pivot[1],
    z: pivot[2],
  });
  function headingTransform(heading: number): Affine3D {
    const radians = (heading * Math.PI) / 180;
    const c = detCos(radians),
      s = detSin(radians);
    return {
      ...affine3D.identity(),
      m00: c,
      m02: s,
      m20: -s,
      m22: c,
      m03: -c * origin.x - s * origin.z,
      m13: -origin.y,
      m23: s * origin.x - c * origin.z,
    };
  }
  async function sample(
    action: number,
    time: number,
    heading: number,
    charge: (count: number) => void,
  ) {
    const turn = headingTransform(heading);
    const poses = new Map<string, { pose: MotionPose; basis: Affine3D; scene: string }>();
    const draws: Draw[] = [];
    for (const { part, prepared, attached } of parts) {
      let base = turn;
      if (part.attachment) {
        const { actor: parent, socket } = part.attachment;
        const owner = poses.get(parent)!;
        const local = owner.pose.sockets[socket];
        if (!local)
          throw new Error(
            args.placement!.file +
              "#" +
              part.id +
              ".SocketAttachment3D.socket: missing " +
              parent +
              "." +
              socket,
          );
        base = affine3D.multiply(affine3D.identity(), owner.basis, local);
      }
      const basis = affine3D.multiply(affine3D.identity(), base, part.transform);
      const motion = attached ?? actions[action]!;
      const pose = motion.pose(time);
      poses.set(part.id, { basis, pose, scene: motion.scene });
      for (const draw of await prepared.draw(pose, motion.scene, charge, basis)) draws.push(draw);
    }
    return { draws, actor: poses.get(actor.part.id)! };
  }
  return {
    subject,
    actions,
    sample,
    headingTransform,
    placement: actor.part.transform,
    targets: actor.prepared.targets,
  };
}
