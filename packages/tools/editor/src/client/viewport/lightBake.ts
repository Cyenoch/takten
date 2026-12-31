import { Assets, canBeNamed } from "@takten/assets";
import { Light3D, LightProbeVolume3D, replaceLightProbeSource } from "@takten/graphics3d";
import { Schema } from "effect";
import { folderOf, nameOf } from "../../plugins/assets/model";
import type { EditorService } from "../editor";
import { runEditorPromise } from "../runtime";
import type { EditView } from "./editView";

type Request = typeof import("../../lightBake").lightBakeRequest.Type;
const review = Schema.fromJsonString(
  Schema.Struct({
    kind: Schema.Literals(["shadow", "probe"]),
    revision: Schema.NonEmptyString,
    name: Schema.optionalKey(Schema.NonEmptyString),
    sources: Schema.Record(Schema.String, Schema.String),
  }),
);

type Field =
  | { kind: "shadow"; path: string; texture?: Uint8Array<ArrayBuffer> }
  | { kind: "probe"; bytes: Uint8Array };

type Bake = { asset: Blob; sources: Readonly<Record<string, string>>; name?: string };
export type LightingCandidate = {
  revision: string;
  bake?: Bake;
  field: Field;
};

/** Declare one transient source for the entire comparison. Only this view's draw sees it. */
export async function compareLighting(
  view: EditView,
  file: string,
  target: string,
  { revision, field }: LightingCandidate,
  signal: AbortSignal,
) {
  const { editor, app } = view;
  const { world } = app;
  const assetsAtOpen = editor.connection.state.assets;
  let shown = false;
  const current = () => {
    const { selection } = editor.ui.state;
    if (
      !shown ||
      editor.connection.state.assets !== assetsAtOpen ||
      editor.view.state.current !== view ||
      editor.ui.state.file !== file ||
      selection.length !== 1 ||
      selection[0] !== target ||
      editor.running.state.resolved ||
      editor.wantedPose
    )
      return;
    return view.entity(target);
  };
  const show = (next: boolean) => {
    shown = next;
    view.spatial?.redraw();
  };
  signal.throwIfAborted();
  if (field.kind === "probe") {
    const id = crypto.randomUUID();
    replaceLightProbeSource(app, id, field.bytes);
    view.reviewLighting(
      {
        bind() {
          const entity = current();
          if (entity === undefined || !world.has(entity, LightProbeVolume3D)) return;
          const previous = world.getField(entity, LightProbeVolume3D, "source");
          world.setField(entity, LightProbeVolume3D, "source", id);
          return () => world.setField(entity, LightProbeVolume3D, "source", previous);
        },
        dispose() {
          replaceLightProbeSource(app, id, undefined);
        },
      },
      signal,
    );
  } else {
    const { path, texture } = field;
    const assets = app.get(Assets);
    const handle = assets.declare("texture", path);
    let release: (() => void) | undefined;
    const lifetime = view.reviewLighting(
      {
        ...(texture && { texture: { path, bytes: texture } }),
        bind() {
          const entity = current();
          if (entity === undefined || !world.has(entity, Light3D)) return;
          const previous = world.getField(entity, Light3D, "bakedShadow");
          world.setField(entity, Light3D, "bakedShadow", handle);
          return () => world.setField(entity, Light3D, "bakedShadow", previous);
        },
        dispose() {
          release?.();
          if (texture) assets.release([handle]);
        },
      },
      signal,
    );
    release = assets.retain([handle]);
    await runEditorPromise(assets.whenLoaded([handle]), lifetime);
    lifetime.throwIfAborted();
  }
  signal.throwIfAborted();
  // The host may finish importing a field after this snapshot has been superseded.
  await editor.connection.request({ type: "list", expectedRevision: revision });
  signal.throwIfAborted();
  return show;
}

export async function reviewLighting(
  view: EditView,
  recipe: Request,
  saved: string | undefined,
  signal: AbortSignal,
): Promise<LightingCandidate> {
  const { editor } = view;
  const revision = recipe.expectedRevision;
  let field: Field;
  let bake: Bake | undefined;
  if (saved) {
    field =
      recipe.kind === "shadow"
        ? { kind: "shadow", path: saved }
        : { kind: "probe", bytes: await runEditorPromise(view.platform.fetchBytes(saved), signal) };
  } else {
    const result = await editor.service.lightBake(recipe, signal);
    const data = Schema.decodeUnknownSync(review)(result.get("review"));
    const asset = result.get("asset");
    if (!(asset instanceof Blob) || data.kind !== recipe.kind || data.revision !== revision)
      throw new Error("The lighting review no longer matches the selection. Bake again.");
    bake = { asset, sources: data.sources, name: data.name };
    if (recipe.kind === "shadow") {
      const texture = result.get("texture");
      if (!(texture instanceof Blob)) throw new Error("Missing imported shadow field");
      field = {
        kind: "shadow",
        path: ".preview/" + crypto.randomUUID() + ".layers.png",
        texture: new Uint8Array(await texture.arrayBuffer()),
      };
    } else field = { kind: "probe", bytes: new Uint8Array(await asset.arrayBuffer()) };
  }
  return { revision, bake, field };
}

export function validLightPath(path: string, kind: Request["kind"]) {
  return (
    path.endsWith(kind === "shadow" ? ".layers.png" : ".probes") &&
    canBeNamed(path) &&
    !/[?\\:\0]/.test(path) &&
    path
      .split("/")
      .every((part) => part.length > 0 && !part.startsWith(".") && part === part.trim())
  );
}

export async function changedSources(editor: EditorService, bake: Bake, signal: AbortSignal) {
  const changed = await editor.service.post(
    "/api/models/lighting",
    { kind: "changes", sources: bake.sources },
    signal,
  );
  return Schema.decodeUnknownSync(Schema.Array(Schema.String))(changed);
}

const upload = Schema.Struct({ from: Schema.NonEmptyString });
export async function saveLighting(
  editor: EditorService,
  candidate: LightingCandidate,
  path: string,
  signal: AbortSignal,
) {
  if (!candidate.bake) throw new Error("Pick a new field to save");
  const { asset } = candidate.bake;
  const to = editor.assetFileOf(path);
  const query = new URLSearchParams({ name: nameOf(to), folder: folderOf(to) });
  await editor.connection.request({ type: "list", expectedRevision: candidate.revision });
  return editor.connection.requestOrdered(async () => {
    signal.throwIfAborted();
    const raw = await editor.service.upload("/_editor/upload?" + query, asset, signal);
    signal.throwIfAborted();
    // The uploader can suggest a free name. Commit only the reviewed destination.
    const { from } = Schema.decodeUnknownSync(upload)(raw);
    return {
      type: "edit",
      label: "asset.add",
      expectedRevision: candidate.revision,
      commands: [{ name: "asset.add", input: { files: [{ from, to }] } }],
    } as const;
  });
}
