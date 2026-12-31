import { relative } from "node:path";
import {
  AssetsServiceKey,
  BuildServiceKey,
  captureBuildInputs,
  hashCode,
  loadAuthoring,
  scanAssets,
  type LoadedAuthoring,
} from "@takten/build";
import { captureGeometry } from "@takten/build/collision";
import { ProjectDocuments, type LiveSession } from "@takten/session";
import { sha256Hex } from "@takten/tools-host";
import { Effect, Schema } from "effect";

import { computeProjectContentState } from "./contentRoutes";

export const playSelection = Schema.Struct({
  source: Schema.Literals(["session", "disk"]),
  expectedRevision: Schema.optionalKey(Schema.NonEmptyString),
  geometryFingerprint: Schema.optionalKey(Schema.String),
});

export interface LoadedEditorGame {
  readonly hash: string;
  readonly graphics3D: boolean;
  readonly documentModule: "documents" | "prefabs" | undefined;
}

/** The browser already has the project's executable code. Only compatible data may
 * enter that page. An unbuilt code buffer must never masquerade as the loaded game. */
export const captureEditorPlay = Effect.fn("Editor.capturePlay")(function* (
  session: LiveSession<LoadedAuthoring>,
  { source, expectedRevision, geometryFingerprint }: typeof playSelection.Type,
  page: LoadedEditorGame | null,
) {
  const { root } = session.project;
  const select = Effect.tryPromise({
    try: async () => {
      const selected = await session.documents.snapshot(expectedRevision);
      const dirty = Object.keys(selected.files).filter(
        (path) => /\.(?:[cm]?[jt]sx?|glsl|wgsl)$/.test(path) || path === "takten.json",
      );
      if (dirty.length) {
        throw new Error(
          `[play] ${dirty.join(", ")}: save or discard source edits before loading this code in the Editor, or select disk`,
        );
      }
      return selected;
    },
    catch: (cause) => cause,
  });
  const { host, receipt, modified } = yield* captureBuildInputs(
    root,
    source === "session" ? select : undefined,
    expectedRevision !== undefined ? { expectedRevision } : {},
  );
  const project = yield* host.project.current;
  const build = yield* host.service(BuildServiceKey);
  const assetsService = yield* host.service(AssetsServiceKey);
  const generated = yield* build.generate();
  return yield* Effect.tryPromise({
    try: async () => {
      const authoring = await loadAuthoring(project);
      const game = await hashCode(project, authoring.files);
      if (!page || game.hash !== page.hash) {
        throw new Error("[play] game code changed. Reload the project before starting Play.");
      }
      const content = await computeProjectContentState(project, { authoring });
      const docs = await ProjectDocuments.open(project, authoring, (file) => build.ownerOf(file));
      const changed = new Set(modified);
      const assets = [];
      const assetSubpackages = { ...content.snapshot.assetSubpackages };
      const playable = assetsService.runtimeAssets(scanAssets(project, generated.models.sprites), {
        graphics3D: page.graphics3D,
      });
      for (const { path, file, sprite } of playable) {
        // The compiled payload is already included once below, including its linked curves.
        if (generated.animations.has(path)) continue;
        const asset = sprite
          ? {
              content: new Blob([new Uint8Array(sprite.content)], { type: "image/png" }),
              siblings: undefined,
            }
          : await assetsService.readImport(project, path);
        if (!asset) throw new Error(`[play] missing asset: ${path}`);
        // Accepted asset buffers may have no matching bytes on disk.
        const inline =
          sprite !== undefined ||
          generated.models.assets.has(path) ||
          changed.has(relative(project.root, file).replaceAll("\\", "/"));
        const capture = (key: string, bytes: Uint8Array, type: string) => ({
          path: key,
          version: sha256Hex(bytes),
          ...(inline && {
            url: `data:${type};base64,${Buffer.from(bytes).toString("base64")}`,
          }),
        });
        assets.push(capture(path, await asset.content.bytes(), asset.content.type));
        for (const part of asset.siblings ?? []) {
          assets.push(capture(part.path, part.bytes, Bun.file(part.path).type));
          const owner = assetSubpackages[path];
          if (owner) assetSubpackages[part.path] = owner;
        }
      }
      return {
        ...receipt,
        documentModule: page.documentModule,
        modified,
        snapshot: { ...content.snapshot, assetSubpackages },
        animations: Object.fromEntries(generated.animations),
        playedByCode: await game.playedByCode(generated, "web"),
        documents: Object.fromEntries(docs.session.documents),
        geometry3D: captureGeometry(docs.session, geometryFingerprint),
        data: Object.fromEntries(docs.session.data),
        assets,
      };
    },
    catch: (cause) => cause,
  });
}, Effect.scoped);
