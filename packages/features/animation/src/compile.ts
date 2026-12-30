import {
  DocumentError,
  encodeScalar,
  jsonPointer,
  unknownNames,
  type DocumentIssue,
  type ResolvedEntity,
  type ScalarFieldType,
} from "@takten/scene";

import { parseTrackPath, type TrackPath } from "./clip";
import {
  blendOf,
  normalizeClip,
  parseJson,
  type AnimationSchema,
  type ClipDoc,
  type KeyDoc,
} from "./clipDoc";
import type { ParameterDocs } from "./condition";
import {
  ANIMATION_DATA_VERSION,
  type AnimationData,
  type ClipData,
  type MachineData,
  type SkinData,
  type SkinSetData,
  type TimelineData,
  type TrackData,
} from "./data";
import type { ModelAnimationData, ModelBindingData, ModelBindingDoc } from "./modelData";
import { resolveLayerBlend } from "./layerPlan";
import { takeKey } from "./layerSource";
import { ModelRoot } from "./modelRoot";
import { validateModelBinding } from "./modelValidation";
import { normalizeMachine, type MachineDoc, type MotionDoc } from "./machineDoc";
import { normalizeSkin, type SkinDoc } from "./skinDoc";
import { normalizeSkinSet, type SkinSetDoc } from "./skinSetDoc";
import { inlineMachines } from "./subMachines";
import { TIMELINE_SUFFIX, validateTimeline } from "./editing/timelineDoc";

export const CLIP_SUFFIX = ".clip.json";
export const MACHINE_SUFFIX = ".machine.json";
export const SKIN_SUFFIX = ".skin.json";
export const SKIN_SET_SUFFIX = ".skinset.json";

const version = ANIMATION_DATA_VERSION;

/** Values as the field stores them; paths and names of project lists stay text. Throws `DocumentError`. */
export function compileClip(
  doc: ClipDoc,
  file: string,
  schema: AnimationSchema,
  models?: ReadonlyMap<string, ModelAnimationData>,
): ClipData {
  const { tracks, imported: _, model, ...rest } = normalizeClip(doc, file, schema);
  const linked = model && linkModel(file, model, models);
  if (linked && rest.length === 0)
    throw new DocumentError({
      issues: [{ file, path: "/length", message: "model clip duration must be positive" }],
    });
  const compiled: Record<string, TrackData> = {};
  const issues: DocumentIssue[] = [];
  for (const [path, track] of Object.entries(tracks ?? {})) {
    const at = parseTrackPath(path) as TrackPath;
    const type = schema.registry.get(at.component)?.fields.get(at.field) as ScalarFieldType;
    const named = (type.kind === "enum" || type.kind === "flags") && type.names !== undefined;
    const encode = (time: string, value: number | boolean | string): number | string => {
      for (const name of unknownNames(type, value)) {
        const message = `the project's names have no "${name}"; "names.rename" replaces it`;
        issues.push({ file, path: jsonPointer(["tracks", path, "keys", time]), message });
      }
      if (type.kind === "asset" || named) return value as string;
      return Number(encodeScalar(type, value, () => 0));
    };
    const keys = Object.fromEntries(
      Object.entries(track.keys).map(([time, raw]) => {
        if (typeof raw !== "object") return [time, encode(time, raw)];
        const key = raw as KeyDoc<number | boolean | string>;
        return [time, { ...key, value: encode(time, key.value) }];
      }),
    );
    compiled[path] = {
      blend: blendOf(type),
      ...(type.kind === "asset" && { asset: type.asset }),
      ...(named && { names: type.names }),
      ...(named && type.kind === "flags" && { mask: true as const }),
      ...(track.ease !== undefined && { ease: track.ease }),
      ...(track.shortest && { shortest: true }),
      keys,
    };
  }
  for (const [id, { layer }] of Object.entries(rest.effects ?? {})) {
    if (
      layer === undefined ||
      (Object.hasOwn(schema.registry.nameLists, "layer") &&
        schema.registry.names("layer").includes(layer))
    )
      continue;
    const message = `the project has no layer "${layer}"; "names.rename" replaces it`;
    issues.push({ file, path: jsonPointer(["effects", id, "layer"]), message });
  }
  if (issues.length > 0) throw new DocumentError({ issues });
  return {
    version,
    kind: "clip",
    ...rest,
    ...(linked && { model: linked, length: rest.length ?? linked.take.duration }),
    ...(Object.keys(compiled).length > 0 && { tracks: compiled }),
  };
}

function linkModel(
  file: string,
  doc: ModelBindingDoc,
  models?: ReadonlyMap<string, ModelAnimationData>,
): ModelBindingData {
  const fail = (key: string, message: string): never => {
    throw new DocumentError({
      issues: [{ file, path: "/model/" + key, message: doc.source + ": " + message }],
    });
  };
  const data = models?.get(doc.source) ?? fail("source", "missing model animation data");
  const name = doc.scene ?? data.defaultScene;
  const scene =
    data.scenes.find((s) => s.name === name) ?? fail("scene", `unknown scene "${name}"`);
  const take =
    data.clips.find((t) => t.id === doc.clip) ??
    data.clips.find((t) => t.name === doc.clip) ??
    fail("clip", `unknown take "${doc.clip}"`);
  const selected = new Set<number>();
  if (doc.mask) {
    for (const id of doc.mask) {
      const target =
        scene.nodes.find((node) => node.id === id) ?? fail("mask", `unknown target "${id}"`);
      selected.add(target.index);
    }
    if (doc.includeDescendants)
      for (const node of scene.nodes) if (selected.has(node.parent)) selected.add(node.index);
  }
  const binding = {
    source: doc.source,
    scene,
    take,
    ...(doc.mask && {
      mask: scene.nodes.filter((node) => selected.has(node.index)).map((node) => node.index),
    }),
    ...(doc.rootMotion && { rootMotion: doc.rootMotion }),
  };
  validateModelBinding(binding, fail);
  if (binding.rootMotion?.yaw) {
    try {
      return { ...binding, yaw: new ModelRoot(binding).yaw };
    } catch (cause) {
      if (cause instanceof Error) fail("rootMotion", cause.message);
      throw cause;
    }
  }
  return binding;
}

/** Sprite keys whose sequence is not defined in the app. */
export function unknownSequences(
  doc: ClipDoc,
  file: string,
  hasSequence: (name: string) => boolean,
): DocumentIssue[] {
  const issues: DocumentIssue[] = [];
  for (const [id, track] of Object.entries(doc.sprites ?? {})) {
    for (const [time, { sequence }] of Object.entries(track.keys)) {
      if (hasSequence(sequence)) continue;
      issues.push({
        file,
        path: jsonPointer(["sprites", id, "keys", time, "sequence"]),
        message: `there is no sequence "${sequence}"`,
      });
    }
  }
  return issues;
}

/** Puts the machines that states stand for in their place; `machineOf` returns their documents by name. */
export function compileMachine<P extends ParameterDocs>(
  doc: MachineDoc<P>,
  file: string,
  machineOf: (name: string) => MachineDoc | undefined = () => undefined,
): MachineData<P> {
  const { editor: _, ...whole } = inlineMachines(file, normalizeMachine(doc, file), (name) => {
    const inner = machineOf(name);
    if (inner === undefined) {
      throw new DocumentError({
        issues: [{ file, path: "", message: `there is no state machine "${name}"` }],
      });
    }
    return normalizeMachine(inner, name);
  });
  return { version, kind: "machine", ...whole } as MachineData<P>;
}

export function compileSkin(doc: SkinDoc, file: string): SkinData {
  const { binding: _binding, ...mesh } = normalizeSkin(doc, file);
  return { version, kind: "skin", ...mesh };
}

export function compileSkinSet(doc: SkinSetDoc, file: string): SkinSetData {
  return { version, kind: "skinSet", ...normalizeSkinSet(doc, file) };
}

export function compileTimelineData(doc: unknown, file: string): TimelineData {
  return { version, kind: "timeline", doc: validateTimeline(doc, file) };
}

/**
 * Tracks of clips that write what a skin set chooses for a part of the same name. If one entity uses both, the clip wins
 * as long as it plays. Not an error: two characters may call their parts the same.
 */
export function skinSetConflicts(
  compiled: Readonly<Record<string, AnimationData>>,
): DocumentIssue[] {
  /** The sets by part and field. */
  const sets = new Map<string, string[]>();
  for (const [file, data] of Object.entries(compiled)) {
    if (data.kind !== "skinSet") continue;
    for (const [part, { texture, skin }] of Object.entries(data.parts)) {
      const fields = [
        ...(skin === undefined ? ["Sprite.anchorX", "Sprite.anchorY"] : ["SkinnedMesh2D.skin"]),
        ...(texture === undefined ? [] : ["Sprite.texture", "SkinnedMesh2D.texture"]),
      ];
      for (const field of fields) {
        const key = `${part}:${field}`;
        sets.set(key, [...(sets.get(key) ?? []), file]);
      }
    }
  }
  const issues: DocumentIssue[] = [];
  const check = (file: string, place: readonly string[], part: string, field: string) => {
    const found = sets.get(`${part}:${field}`);
    if (!found) return;
    const what = part === "" ? field : `${field} of "${part}"`;
    const message = `${what} is also chosen by ${found.join(", ")}; on an entity that uses both, this clip wins`;
    issues.push({ file, path: jsonPointer(place), message });
  };
  for (const [file, data] of Object.entries(compiled)) {
    if (data.kind !== "clip") continue;
    for (const path of Object.keys(data.tracks ?? {})) {
      const { part, component, field } = parseTrackPath(path) as TrackPath;
      check(file, ["tracks", path], part, `${component}.${field}`);
    }
    for (const [id, { part = "" }] of Object.entries(data.sprites ?? {})) {
      check(file, ["sprites", id], part, "Sprite.texture");
    }
  }
  return issues;
}

const kindOf = (path: string) =>
  path.endsWith(CLIP_SUFFIX)
    ? "clip"
    : path.endsWith(MACHINE_SUFFIX)
      ? "machine"
      : path.endsWith(SKIN_SUFFIX)
        ? "skin"
        : path.endsWith(SKIN_SET_SUFFIX)
          ? "skinSet"
          : path.endsWith(TIMELINE_SUFFIX)
            ? "timeline"
            : undefined;

/**
 * Compiles every clip, machine, timeline, skin and skin set among `paths`, by their suffix. Machines that others contain must be among
 * `paths` too. Problems of all files are thrown together as one `DocumentError`.
 */
export async function compileAnimations(
  schema: AnimationSchema,
  readText: (path: string) => Promise<string>,
  paths: readonly string[],
  models?: ReadonlyMap<string, ModelAnimationData>,
): Promise<Record<string, AnimationData>> {
  const issues: DocumentIssue[] = [];
  const attempt = <T>(run: () => T): T | undefined => {
    try {
      return run();
    } catch (error) {
      if (!(error instanceof DocumentError)) throw error;
      issues.push(...error.issues);
      return undefined;
    }
  };
  const docs = new Map<string, unknown>();
  for (const path of paths) {
    if (kindOf(path) === undefined) continue;
    const text = await readText(path);
    const doc = attempt(() => parseJson(text, path));
    if (doc !== undefined) docs.set(path, doc);
  }
  const out: Record<string, AnimationData> = {};
  for (const [path, doc] of docs) {
    const machineOf = (name: string) =>
      kindOf(name) === "machine" ? (docs.get(name) as MachineDoc | undefined) : undefined;
    const data = attempt((): AnimationData => {
      const kind = kindOf(path);
      if (kind === "timeline") return compileTimelineData(doc, path);
      if (kind === "clip") return compileClip(doc as ClipDoc, path, schema, models);
      if (kind === "machine") return compileMachine(doc as MachineDoc, path, machineOf);
      if (kind === "skinSet") return compileSkinSet(doc as SkinSetDoc, path);
      return compileSkin(doc as SkinDoc, path);
    });
    if (data) out[path] = data;
  }
  for (const [file, data] of Object.entries(out)) {
    if (data.kind !== "machine") continue;
    const resolved = attempt(() => resolveMachineSources(file, data, out, models));
    if (resolved) out[file] = resolved;
  }
  if (issues.length > 0) throw new DocumentError({ issues });
  return out;
}

/** Link the complete machine closure before any editor or build can publish it. */
export function resolveMachineSources(
  file: string,
  machine: MachineData,
  compiled: Readonly<Record<string, AnimationData>>,
  models?: ReadonlyMap<string, ModelAnimationData>,
): MachineData {
  const issues: DocumentIssue[] = [];
  const takes: Record<string, ModelBindingData> = {};
  const references: Record<string, ModelBindingData> = Object.create(null);
  const binding = machineBinding(
    file,
    machine,
    compiled,
    issues,
    models,
    takes,
    !!machine.layers?.length,
  );
  for (const [i, layer] of (machine.layers ?? []).entries()) {
    const path = "/layers/" + i + "/";
    function fail(key: string, message: string): never {
      throw new DocumentError({
        issues: [{ file, path: path + key, message: layer.id + ": " + message }],
      });
    }
    const child = compiled[layer.machine];
    if (layer.machine === file) fail("machine", "recursive layer");
    if (child?.kind !== "machine") fail("machine", "missing machine " + layer.machine);
    if (child.layers?.length) fail("machine", "nested parallel layers in " + layer.machine);
    if (!binding) fail("machine", "base needs a resolved model clip");
    const other = machineBinding(layer.machine, child, compiled, issues, models, {}, true, true);
    if (!other || other.source !== binding.source || other.scene.name !== binding.scene.name)
      fail("machine", "incompatible model in " + layer.machine);
    let reference: ModelBindingData | undefined;
    if (layer.mode === "additive" && layer.reference !== "rest") {
      const take = layer.reference.take;
      const data = models?.get(binding.source);
      const found =
        data?.clips.find((t) => t.id === take) ?? data?.clips.find((t) => t.name === take);
      if (!found) fail("reference/take", "unknown take " + take);
      reference = { source: binding.source, scene: binding.scene, take: found };
      references[layer.id] = reference;
    }
    resolveLayerBlend(layer, binding, reference?.take, fail);
  }
  if (issues.length) throw new DocumentError({ issues });
  return {
    ...machine,
    ...(Object.keys(takes).length && { takes }),
    ...(Object.keys(references).length && { references }),
  };
}

function machineBinding(
  file: string,
  machine: MachineData,
  compiled: Readonly<Record<string, AnimationData>>,
  issues: DocumentIssue[],
  models?: ReadonlyMap<string, ModelAnimationData>,
  takes: Record<string, ModelBindingData> = {},
  required = false,
  overlay = false,
): ModelBindingData | undefined {
  let binding: ModelBindingData | undefined;
  function visit(motion: MotionDoc, path: string[]) {
    if (motion.blend) {
      for (const [id, point] of Object.entries(motion.blend.points))
        visit(point, [...path, "blend", "points", id]);
    } else if (motion.add) {
      visit(motion.add.base, [...path, "add", "base"]);
      visit(motion.add.delta, [...path, "add", "delta"]);
    } else {
      const ref = motion.clip;
      let model: ModelBindingData | undefined;
      if (typeof ref === "string") {
        const clip = compiled[ref];
        if (clip?.kind === "clip") model = clip.model;
        if (!model) {
          if (required)
            issues.push({
              file,
              path: jsonPointer([...path, "clip"]),
              message: "expected a model clip: " + ref,
            });
          return;
        }
      } else {
        const key = takeKey(ref);
        model =
          machine.takes?.[key] ??
          (takes[key] ??= linkModel(
            file,
            { source: ref.library, clip: ref.take, ...(ref.binding && { scene: ref.binding }) },
            models,
          ));
      }
      if (overlay && model.rootMotion)
        issues.push({
          file,
          path: jsonPointer([...path, "clip"]),
          message: "only the base machine can extract rootMotion",
        });
      if (binding && (model.source !== binding.source || model.scene.name !== binding.scene.name)) {
        issues.push({
          file,
          path: jsonPointer([...path, "clip"]),
          message: `${motion.clip} uses ${model.source} scene "${model.scene.name}", expected ${binding.source} scene "${binding.scene.name}"`,
        });
      }
      binding ??= model;
    }
  }
  for (const [id, state] of Object.entries(machine.states))
    if (state.machine === undefined) visit(state, ["states", id]);
  return binding;
}

/** Validate the effective prefab overrides after resolving the project's compiled clip dependencies. */
export function validateModelDrivers(
  file: string,
  entities: ReadonlyMap<string, ResolvedEntity>,
  compiled: Readonly<Record<string, AnimationData>>,
): void {
  const issues: DocumentIssue[] = [];
  for (const [entity, { components }] of entities) {
    const visual = components["Model3D"];
    if (components["AnimationPlayer"] && components["AnimationStateMachine"])
      issues.push({
        file,
        path: jsonPointer(["entities", entity, "AnimationStateMachine"]),
        message: "entity " + entity + ": AnimationPlayer conflicts with AnimationStateMachine",
      });
    for (const [owner, field] of [
      ["AnimationPlayer", "clip"],
      ["AnimationStateMachine", "machine"],
    ] as const) {
      const name = components[owner]?.[field];
      if (typeof name !== "string" || !name) continue;
      const data = compiled[name];
      const binding =
        data?.kind === "clip"
          ? data.model
          : data?.kind === "machine"
            ? machineBinding(name, data, compiled, issues)
            : undefined;
      if (!binding) continue;
      const path = jsonPointer(["entities", entity, owner, field]);
      if (components["ModelAnimation3D"])
        issues.push({
          file,
          path,
          message: `entity ${entity}: ${owner} conflicts with ModelAnimation3D`,
        });
      if (
        visual &&
        ((visual["source"] && visual["source"] !== binding.source) ||
          (visual["scene"] && visual["scene"] !== binding.scene.name))
      ) {
        issues.push({
          file,
          path,
          message: `entity ${entity}: ${owner} needs Model3D ${binding.source} scene "${binding.scene.name}"`,
        });
      }
    }
  }
  if (issues.length) throw new DocumentError({ issues });
}
