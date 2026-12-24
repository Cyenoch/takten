import {
  CLIP_SUFFIX,
  MACHINE_SUFFIX,
  compileClip,
  type ClipDoc,
  type MachineDoc,
  motionClipRefs,
} from "@takten/animation/documents";
import { validateModelSelection3D } from "@takten/assets";
import type { LoadedAuthoring } from "@takten/build";

import {
  motionOrder,
  restMotion,
  type MotionDocument,
  type MotionInspection,
} from "@takten/animation/motion";
import { resolveDocument } from "@takten/scene";
import { compileModel } from "../compile";
import { inspectMotion } from "../motion";
import type { ModelInput, Selection } from "./input";
import { page, type Row } from "./report";
import type { Args } from "./requests";

export function supplied(inspection: MotionInspection): MotionDocument {
  return {
    version: 1,
    model: inspection.model,
    rig: inspection.rig,
    clips: inspection.clips,
    sockets: {},
  };
}
export async function motionSource(input: ModelInput) {
  const imported = input.voxel ? undefined : await inspectMotion(input.bytes, input.model);
  const doc = input.motion ?? (imported && supplied(imported));
  const takes = Object.entries(doc?.clips ?? {}).map(([id, clip]) => ({
    id,
    clip,
    authored: !!input.motion,
  }));
  if (imported && input.motion) {
    for (const [name, clip] of Object.entries(imported.clips)) {
      const id = Object.hasOwn(input.motion.clips, name) ? "supplied:" + name : name;
      takes.push({ id, clip, authored: false });
    }
  }
  return { doc, imported, takes };
}
type Source = Awaited<ReturnType<typeof motionSource>>;

export function gameUsers(selection: Selection, authoring: LoadedAuthoring, selector?: string) {
  const { model } = selection.input;
  const linked = new Map<string, ClipDoc>();
  const placements: {
    id: string;
    scene?: string | undefined;
    clip?: string | undefined;
    clip2?: string | undefined;
  }[] = [];
  const users: Row[] = [],
    markers: Row[] = [],
    layers: Row[] = [];
  const asset = (path: string) =>
    path.startsWith(selection.assetsFolder + "/")
      ? path.slice(selection.assetsFolder.length + 1)
      : path;
  const clips = new Set<string>(),
    machines = new Set<string>();
  const parents = new Map<string, { file: string; name: string }[]>();
  for (const [file, data] of selection.data) {
    if (!file.startsWith(selection.assetsFolder + "/") || !file.endsWith(CLIP_SUFFIX)) continue;
    const clip = data as ClipDoc;
    if (clip.model?.source !== model || (selector && clip.model.clip !== selector)) continue;
    users.push({ id: file, kind: "clip", ...clip.model });
    linked.set(file, clip);
    clips.add(asset(file));
    for (const section of ["markers", "events"] as const) {
      for (const [track, row] of Object.entries(clip[section] ?? {})) {
        for (const [time, value] of Object.entries(row.keys))
          markers.push({
            id: [file, section, track, time].join("/"),
            file,
            section,
            track,
            time: Number(time),
            value,
          });
      }
    }
  }
  for (const [file, data] of selection.data) {
    if (!file.startsWith(selection.assetsFolder + "/") || !file.endsWith(MACHINE_SUFFIX)) continue;
    const machine = data as unknown as MachineDoc;
    for (const layer of machine.layers ?? []) {
      const refs = parents.get(layer.machine) ?? [];
      refs.push({ file, name: layer.id });
      parents.set(layer.machine, refs);
    }
    for (const [name, state] of Object.entries(machine.states)) {
      if ("machine" in state) {
        if (state.machine) {
          const refs = parents.get(state.machine) ?? [];
          refs.push({ file, name });
          parents.set(state.machine, refs);
        }
        continue;
      }
      const used = motionClipRefs(state).filter((clip) =>
        typeof clip === "string"
          ? clips.has(clip)
          : clip.library === model && (!selector || clip.take === selector),
      );
      if (!used.length) continue;
      machines.add(asset(file));
      users.push({ id: file + "/" + name, file, kind: "state", clips: used });
    }
  }
  for (const machine of machines) {
    for (const { file, name } of parents.get(machine) ?? []) {
      machines.add(asset(file));
      users.push({ id: file + "/" + name, file, kind: "state", machine });
    }
  }
  for (const file of selection.documents.keys()) {
    const scene = resolveDocument(selection.documents, authoring.registry, file);
    for (const [entity, { components }] of scene.entities) {
      const id = file + "#" + entity;
      if (components.Model3D?.source === model) {
        users.push({ id, file, entity, kind: "model", scene: components.Model3D.scene });
        const playback = components.ModelAnimation3D;
        placements.push({
          id,
          scene: components.Model3D.scene as string | undefined,
          clip: playback?.clip as string | undefined,
          clip2: playback?.clip2 as string | undefined,
        });
        for (const field of ["clip", "clip2"] as const) {
          const clip = playback?.[field];
          if (!clip || (selector && clip !== selector)) continue;
          layers.push({
            id: id + "/ModelAnimation3D/" + field,
            file,
            entity,
            component: "ModelAnimation3D",
            field,
            clip,
            weight: playback?.weight ?? 0,
          });
        }
      }
      for (const [name, field, paths] of [
        ["AnimationPlayer", "clip", clips],
        ["AnimationStateMachine", "machine", machines],
      ] as const) {
        const ref = components[name]?.[field];
        if (typeof ref === "string" && paths.has(ref))
          layers.push({ id: id + "/" + name, file, entity, component: name, [field]: ref });
      }
    }
  }
  return { users, markers, layers, linked, placements };
}

export async function validateUsers(
  input: ModelInput,
  output: { bytes: Uint8Array; targets?: Record<string, number> },
  { linked, placements }: ReturnType<typeof gameUsers>,
  authoring: LoadedAuthoring,
) {
  if (!linked.size && !placements.length) return;
  const animation = linked.size
    ? {
        ...(output.targets && { targets: output.targets }),
        ...(input.motion && { sockets: input.motion.sockets }),
      }
    : undefined;
  const { descriptor, modelAnimation } = await compileModel(input.model, output.bytes, animation);
  if (modelAnimation) {
    const models = new Map([[input.model, modelAnimation]]);
    const schema = { registry: authoring.registry, events: authoring.animationEvents ?? [] };
    for (const [file, clip] of linked) compileClip(clip, file, schema, models);
  }
  for (const { id, scene, clip, clip2 } of placements) {
    validateModelSelection3D(id, descriptor, { scene, clip });
    if (clip2)
      validateModelSelection3D(id + " ModelAnimation3D.clip2", descriptor, { scene, clip: clip2 });
  }
}

export function inspectRig(
  selection: Selection,
  source: Source,
  query: Args<"motion.inspect">,
  authoring: LoadedAuthoring,
) {
  const { doc, imported, takes } = source;
  const { voxel, model } = selection.input;
  const rig = doc?.rig;
  const {
    topic = "summary",
    target,
    clip,
    ids,
    label,
    parent,
    socket,
    from = 0,
    to = Infinity,
  } = query;
  if (from > to) throw new Error("[INVALID_INPUT] from exceeds to");
  const scenes = imported?.scenes ?? ["Model"];
  const defaultScene = imported?.defaultScene ?? "Model";
  const bindings = rig && rig.kind !== "imported" ? rig.bindings : {};
  const sockets = Object.entries(doc?.sockets ?? {});
  const selected = takes.filter(({ id, clip: take }) => !clip || id === clip || take.name === clip);
  const usage = gameUsers(
    selection,
    authoring,
    clip ? (selected[0]?.clip.name ?? clip) : undefined,
  );
  const rows: Row[] = [];
  switch (topic) {
    case "scenes":
      for (const id of scenes) rows.push({ id, default: id === defaultScene });
      break;
    case "users":
      rows.push(...usage.users);
      break;
    case "layers":
      rows.push(...usage.layers.filter((row) => !query.layer || query.layer === row.id));
      break;
    case "markers":
      rows.push(
        ...usage.markers.filter((row) => Number(row.time) >= from && Number(row.time) <= to),
      );
      break;
    case "bindings":
      for (const id of voxel?.order ?? []) {
        if (!target || target === bindings[id]) rows.push({ id, target: bindings[id] ?? null });
      }
      if (rig?.kind === "imported")
        for (const [id, node] of Object.entries(rig.targets)) {
          if (target && target !== id) continue;
          for (const skin of node.skins)
            rows.push({ id: id + "/" + skin.skin, target: id, ...skin });
        }
      break;
    case "sockets":
      for (const [id, value] of sockets)
        if ((!socket || id === socket) && (!target || target === value.target))
          rows.push({ id, ...value });
      break;
    case "joints":
    case "targets": {
      if (!rig) break;
      const rest = restMotion(rig, voxel);
      const nodes = rig.kind === "imported" ? rig.targets : rig.joints;
      for (const [slot, id] of motionOrder(rig).entries()) {
        const node = nodes[id]!;
        if (topic === "joints" && "role" in node && node.role !== "joint") continue;
        if (
          (target && id !== target) ||
          (label && label !== node.label) ||
          (parent && parent !== node.parent)
        )
          continue;
        const attached = sockets.filter(([, value]) => value.target === id).map(([key]) => key);
        if (socket && !attached.includes(socket)) continue;
        const users = selected.flatMap(({ id: take, clip }) =>
          clip.tracks.filter((t) => t.target === id).map((t) => ({ clip: take, path: t.path })),
        );
        const parts = Object.keys(bindings).filter((part) => bindings[part] === id);
        rows.push({
          id,
          ...node,
          ...(rig.kind === "skeleton" && { slot, assignmentCount: parts.length }),
          restLocal: rest.local[id],
          restWorld: rest.world[id],
          bindings: parts,
          sockets: attached,
          users,
        });
      }
      break;
    }
    case "clips":
    case "tracks":
    case "keys":
      for (const { id, clip: take, authored } of selected) {
        const { tracks, ...meta } = take;
        if (topic === "clips") {
          if (!target || tracks.some((t) => t.target === target))
            rows.push({ id, ...meta, authored, tracks: tracks.length });
          continue;
        }
        for (const { keys, ...track } of tracks) {
          if (target && track.target !== target) continue;
          const key = [id, track.target, track.path].join("/");
          if (topic === "tracks") {
            if (keys[0]!.time <= to && keys.at(-1)!.time >= from)
              rows.push({
                id: key,
                clip: id,
                ...track,
                keys: keys.length,
                from: keys[0]!.time,
                to: keys.at(-1)!.time,
              });
          } else
            for (const item of keys)
              if (item.time >= from && item.time <= to)
                rows.push({ id: key + "/" + item.time, clip: id, ...track, ...item });
        }
      }
      break;
    default:
      rows.push({
        id: model,
        defaultScene,
        scenes: scenes.length,
        rig: rig?.kind ?? "static",
        targets: rig ? motionOrder(rig).length : 0,
        bindings: Object.keys(bindings).length,
        parts: voxel?.order.length,
        sockets: sockets.length,
        clips: takes.length,
        users: usage.users.length,
      });
  }
  return page(
    selection,
    query,
    rows.filter((row) => !ids || ids.includes(row.id)),
    {
      topic,
      units: {
        distance: "m",
        time: "s",
        rotation: "XYZW",
        pivot: "grid cells",
        world: "model space",
      },
      ...(topic === "layers" && {
        stage: "authored",
        active: "Use CLI or MCP with model and step, run, or recording with step.",
      }),
    },
  );
}
