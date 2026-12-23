import {
  applyDataOps,
  applyDocumentOps,
  CommandError,
  locate,
  type DataRoot,
  type DocumentOp,
  type Draft,
  type ProjectView,
  type RemovalCheck,
} from "@takten/commands";
import { eachComponentIn, jsonPointer } from "@takten/scene";
import type { ClipDoc } from "../../clipDoc";
import { CLIP_SUFFIX } from "../../compile";
import type { MotionDocument } from "../types";

const playback = "ModelAnimation3D";
const selectors = ["clip", "clip2"] as const;
export const motionSuffix = ".motion3d.json";

function playbackPath(draft: ProjectView, file: string, id: string) {
  const at = locate(draft.document(file), id);
  if (!at) throw new Error(`${file}: cannot locate ${id}.${playback}`);
  if (at.kind === "own") return [...at.path, playback];
  const added = [...at.layer, "added", at.key, playback];
  if (draft.get(file, added) !== undefined) return added;
  return [...at.layer, "overrides", at.key, playback];
}

function* selectorUsers(
  draft: ProjectView,
  model: string,
  names: ReadonlySet<string> | ReadonlyMap<string, string>,
) {
  for (const [file, data] of draft.data) {
    if (!file.endsWith(CLIP_SUFFIX)) continue;
    const binding = (data as ClipDoc).model;
    if (binding?.source === model && names.has(binding.clip))
      yield {
        file,
        path: ["model", "clip"],
        local: binding.clip,
        current: binding.clip,
        entity: undefined,
        matches: true,
      };
  }

  if (!draft.registry.get(playback)) return;
  for (const [file, doc] of draft.documents) {
    // A pure instance inherits its prefab's rename without a local edit.
    let relevant = false;
    eachComponentIn(doc, (name, fields) => {
      if (name === playback || (name === "Model3D" && fields.source !== undefined)) relevant = true;
    });
    if (!relevant) continue;
    for (const { id, components, inherited } of draft.resolve(file).entities.values()) {
      const animation = components[playback];
      if (!animation) continue;
      const matches = components.Model3D?.source === model;
      const inheritedMatches = inherited?.Model3D?.source === model;
      if (!matches && !inheritedMatches) continue;
      for (const field of selectors) {
        const current = animation[field];
        if (typeof current !== "string" || !names.has(current)) continue;
        const path = [...playbackPath(draft, file, id), field];
        const local = draft.get(file, path);
        // Switching models across an inheritance boundary can require pinning the old selector.
        if (local !== undefined ? matches : matches !== inheritedMatches) {
          yield { file, path, local, current, matches, entity: id };
        }
      }
    }
  }
}

/** Read every consumer against the same snapshot, including both sides of a selector swap. */
export function renameMotionSelectors(draft: Draft, before: MotionDocument, after: MotionDocument) {
  const renamed = new Map<string, string>();
  for (const [id, clip] of Object.entries(before.clips)) {
    const next = after.clips[id];
    if (next && next.name !== clip.name) renamed.set(clip.name, next.name);
  }
  if (!renamed.size) return;
  const clips: DocumentOp[] = [];
  const edits: DocumentOp[] = [];
  for (const { file, path, local, current, matches } of selectorUsers(
    draft,
    before.model,
    renamed,
  )) {
    const ops = file.endsWith(CLIP_SUFFIX) ? clips : edits;
    ops.push({ file, path, before: local, after: matches ? renamed.get(current)! : current });
  }
  if (clips.length) draft.data = applyDataOps(draft.data, clips);
  if (edits.length) draft.documents = applyDocumentOps(draft.documents, edits);
}

export function motionRemovalCheck(before: DataRoot, after?: DataRoot): RemovalCheck | undefined {
  const { model, clips } = before as MotionDocument;
  const removed = new Set(Object.values(clips).map((clip) => clip.name));
  function retain(doc: MotionDocument, missing: Set<string>) {
    if (doc.model !== model) return;
    for (const clip of Object.values(doc.clips)) missing.delete(clip.name);
  }
  if (after) retain(after as MotionDocument, removed);
  if (!removed.size) return;
  return (final, goal) => {
    const missing = new Set(removed);
    for (const [file, data] of final.data) {
      if (file.endsWith(motionSuffix)) retain(data as MotionDocument, missing);
    }
    if (!missing.size) return;
    const references = (project: ProjectView) =>
      [...selectorUsers(project, model, missing)].filter((user) => user.matches);
    const identity = ({ file, path, current }: { file: string; path: string[]; current: string }) =>
      JSON.stringify([file, path, current]);
    const restored = new Set(goal && references(goal).map(identity));
    const issues = references(final)
      .filter((user) => !restored.has(identity(user)))
      .map(({ file, path, current, entity }) => ({
        file,
        path: jsonPointer(path),
        message: `${entity ? entity + " " : ""}still references ${model} selector ${current}`,
      }));
    if (issues.length)
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: issues.map(({ file, path, message }) => `${file}#${path}: ${message}`).join("\n"),
        issues,
      });
  };
}
