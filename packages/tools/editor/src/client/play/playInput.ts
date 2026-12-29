import { capturedGeometry, restoreGeometry } from "@takten/build/collision";
import { dataEqual, editingRegistry, type DataRoot } from "@takten/commands";
import { jsonEqual, normalizeDocument } from "@takten/scene";
import { restoreMainTableRows } from "@takten/tables";
import { Schema } from "effect";

import { EditorContentSnapshotSchema } from "../codeChannel";
import { assetUrl } from "../platform";
import type { EditorService } from "../editor";

export interface PlaySelection {
  readonly source?: "session" | "disk";
  readonly expectedRevision?: string;
  readonly signal?: AbortSignal;
}

const dataRoot: Schema.Decoder<DataRoot> = Schema.Union([
  Schema.Record(Schema.String, Schema.Json),
  Schema.Array(Schema.Json),
]);
const decodeInput = Schema.decodeUnknownSync(
  Schema.Struct({
    source: Schema.Literals(["session", "disk"]),
    revision: Schema.NonEmptyString,
    snapshot: EditorContentSnapshotSchema,
    animations: Schema.Record(Schema.String, Schema.String),
    playedByCode: Schema.Array(
      Schema.Struct({ kind: Schema.NonEmptyString, path: Schema.NonEmptyString }),
    ),
    documents: Schema.Record(Schema.String, Schema.Unknown),
    documentModule: Schema.optionalKey(Schema.Literals(["documents", "prefabs"])),
    geometry3D: Schema.optionalKey(capturedGeometry),
    data: Schema.Record(Schema.String, dataRoot),
    modified: Schema.Array(Schema.String),
    assets: Schema.Array(
      Schema.Struct({
        path: Schema.String,
        version: Schema.NonEmptyString,
        url: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
);

export async function playInput(
  editor: EditorService,
  { source = "session", expectedRevision, signal }: PlaySelection = {},
) {
  const { meta, buildId } = editor.requireContent();
  let base = editor.project.registry;
  const geometryFingerprint = base.geometry3D?.fingerprint;
  const raw = await editor.service.post(
    "/api/content/play",
    { source, expectedRevision, geometryFingerprint },
    signal,
  );
  const input = decodeInput(raw);
  if (editor.requireContent().buildId !== buildId)
    throw new Error("[play] Editor reloaded during capture");
  const { snapshot } = input;
  for (const table of meta.tables) {
    if (table.subpackage !== null || table.mode === undefined) continue;
    const rows = snapshot.mainTables[table.name];
    if (rows === undefined) throw new Error(`[play] missing table ${table.file}`);
    restoreMainTableRows(table.mode, rows);
  }
  const current = editor.connection.state;
  const data = new Map(
    Object.entries(input.data).map(([file, value]) => {
      const original = current.data.get(file);
      return [file, original && dataEqual(original, value) ? original : value] as const;
    }),
  );
  if (input.geometry3D) base = restoreGeometry(base, input.geometry3D);
  const registry = editingRegistry(base, data, editor.allDataKinds);
  if (input.geometry3D && registry.geometry3D?.fingerprint !== input.geometry3D.fingerprint)
    throw new Error("[play] Collision geometry differs from the captured build");
  const documents = new Map(
    Object.entries(input.documents).map(([file, value]) => {
      const document = normalizeDocument(value, file, registry);
      const original = current.documents.get(file);
      return [file, original && jsonEqual(original, document) ? original : document] as const;
    }),
  );
  const assetUrls = Object.fromEntries(
    input.assets.map(({ path, version, url }) => [
      path,
      url ?? `${assetUrl(path)}?snapshot=${version}`,
    ]),
  );
  return {
    ...input,
    registry,
    meta,
    documents,
    data,
    assetUrls,
    assets: [...input.assets.map(({ path }) => path), ...Object.keys(input.animations)],
    status: { ...current.status, unsaved: input.modified, conflicts: [] },
  };
}
