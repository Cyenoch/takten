import type { OwnedFileInfo } from "@takten/build";
import { canBeNamed } from "@takten/assets";
import { type CommandCall } from "@takten/commands";
import { documentKind } from "@takten/scene";
import { updateJsoncTopLevelString } from "@takten/tools-host/jsonc";

import type { FileUses, Upload } from "../../fileRoutes";
import { t, UserError, type EditorService, type OutsideFiles } from "../../client/api";
import { formatOwnedFile, type OwnedFileText } from "../../client/messages/assets";
import { panelsUxText } from "../../client/messages/panelsUx";
import {
  bytesText,
  duplicateAssetPath,
  folderOf,
  isAssetsDirectoryInScope,
  nameOf,
  UPLOAD_LIMIT,
  type BatchMovePlan,
  type PlannedAssetMove,
} from "./model";

export type { FileUses, OwnedFileText };

/** Where documents, data files and code name it. */
export const usesOf = (editor: EditorService, file: string, isFolder: boolean) =>
  editor.service.post("/_editor/assetUses", { file, isFolder }) as Promise<FileUses>;

/** Why an import or project configuration keeps the file as it is; undefined if nothing does. */
export async function ownerOf(
  editor: EditorService,
  file: string,
): Promise<OwnedFileText | undefined> {
  const owners = (await editor.service.post("/_editor/owners", { files: [file] })) as Record<
    string,
    OwnedFileInfo
  >;
  const info = owners[file];
  return info === undefined ? undefined : formatOwnedFile(info);
}

/** Bytes of a file of the assets folder; null for others, and for one that is gone by now. */
export async function bytesOf(editor: EditorService, file: string): Promise<number | null> {
  if (editor.assetPathOf(file) === null) return null;
  return (await editor.service.post("/_editor/assetSize", { file })) as number | null;
}

/** Moves a file of the assets folder where undo finds it; documents are deleted as such. */
export function deleteFile(editor: EditorService, file: string): Promise<boolean> {
  const { documents, data } = editor.connection.state;
  if (documents.has(file) || data.has(file)) {
    return editor.run("document.write", { file, document: null });
  }
  const to = `.takten/files/${crypto.randomUUID()}/${nameOf(file)}`;
  return editor.run("asset.delete", { file, to });
}

/** Deletes one or more files in a single undoable step. */
export function deleteFiles(editor: EditorService, files: readonly string[]): Promise<boolean> {
  if (files.length === 0) return Promise.resolve(true);
  if (files.length === 1) return deleteFile(editor, files[0] as string);
  const { documents, data } = editor.connection.state;
  const commands: CommandCall[] = files.map((file) =>
    documents.has(file) || data.has(file)
      ? { name: "document.write", input: { file, document: null } }
      : {
          name: "asset.delete",
          input: { file, to: `.takten/files/${crypto.randomUUID()}/${nameOf(file)}` },
        },
  );
  return editor.runAll("asset.delete", commands);
}

export interface BatchMoveOutcome {
  readonly ok: boolean;
  /** Subset of planned moves that remain committed at their `to` path if rollback was incomplete. */
  readonly committedMoves: readonly PlannedAssetMove[];
}

/** Rejects mixed batches combining empty-folder moves and command-backed moves before any request runs. */
export function assertSupportedBatchMovePlan(plan: BatchMovePlan): void {
  if (plan.emptyFolderMoves.length > 0 && plan.commandMoves.length > 0) {
    throw new UserError(
      panelsUxText.assets.mixedMoveNotSupported,
      panelsUxText.assets.mixedMoveNotSupported,
    );
  }
}

/**
 * Executes a homogeneous batch move either via `asset.rename` or via sequential `/_editor/code/rename`
 * for empty folders. Mixed batches are rejected upfront before any request runs; sequential empty-folder
 * failures attempt full reverse rollback without early-break and surface every unreverted path + error.
 */
export async function executeBatchMove(
  editor: EditorService,
  plan: BatchMovePlan,
  onPartialCommit?: (committed: readonly PlannedAssetMove[]) => void,
): Promise<BatchMoveOutcome> {
  if (plan.moves.length === 0) return { ok: true, committedMoves: [] };

  assertSupportedBatchMovePlan(plan);

  if (plan.emptyFolderMoves.length > 0) {
    const movedEmpty: PlannedAssetMove[] = [];
    const rollbackEmpty = async (): Promise<{
      readonly unrevertedMoves: PlannedAssetMove[];
      readonly rollbackFailures: string[];
    }> => {
      const unrevertedMoves: PlannedAssetMove[] = [];
      const rollbackFailures: string[] = [];
      for (let i = movedEmpty.length - 1; i >= 0; i -= 1) {
        const move = movedEmpty[i]!;
        try {
          await editor.service.post("/_editor/code/rename", { from: move.to, to: move.from });
        } catch (rollbackErr) {
          unrevertedMoves.unshift(move);
          const msg = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
          rollbackFailures.push(`${move.from} -> ${move.to}: ${msg}`);
        }
      }
      return { unrevertedMoves, rollbackFailures };
    };

    try {
      for (const move of plan.emptyFolderMoves) {
        await editor.service.post("/_editor/code/rename", { from: move.from, to: move.to });
        movedEmpty.push(move);
      }
    } catch (moveError) {
      const { unrevertedMoves, rollbackFailures } = await rollbackEmpty();
      if (unrevertedMoves.length > 0) {
        onPartialCommit?.(unrevertedMoves);
        const origMsg =
          moveError instanceof UserError
            ? moveError.message || moveError.title
            : moveError instanceof Error
              ? moveError.message
              : String(moveError);
        const unrevertedList = unrevertedMoves.map((m) => `${m.from} -> ${m.to}`).join(", ");
        throw new UserError(
          panelsUxText.assets.partialMoveRollbackFailed(origMsg, unrevertedList),
          `${origMsg}\n${rollbackFailures.join("\n")}`,
        );
      }
      throw moveError;
    }
    return { ok: true, committedMoves: plan.moves };
  }

  const commands: CommandCall[] = plan.commandMoves.map(({ from, to }) => ({
    name: "asset.rename",
    input: { from, to },
  }));
  const ok = await editor.runAll("asset.rename", commands);
  return { ok, committedMoves: ok ? plan.moves : [] };
}

/** Creates a sibling copy of `file` undoably (both managed documents/data and plain assets). */
export async function duplicateAsset(
  editor: EditorService,
  file: string,
  existingFiles: Iterable<string>,
): Promise<string | null> {
  const kind = editor.kindOf(file);
  const suffixLength = typeof kind?.files === "string" ? kind.files.length : undefined;
  const to = duplicateAssetPath(file, existingFiles, suffixLength);
  const { documents, data } = editor.connection.state;
  const doc = documents.get(file) ?? data.get(file);
  if (doc !== undefined) {
    const ok = await editor.run("document.write", { file: to, document: structuredClone(doc) });
    return ok ? to : null;
  }
  const assetPath = editor.assetPathOf(file);
  if (assetPath === null) return null;
  const response = await fetch(editor.assetUrl(assetPath));
  if (!response.ok) {
    throw new UserError(t.assets.uploadFailed(nameOf(file)), `HTTP ${response.status}`);
  }
  const blob = await response.blob();
  const copyFile = new File([blob], nameOf(to), { type: blob.type });
  const query = new URLSearchParams({ name: nameOf(to), folder: folderOf(file) });
  const upload = (await editor.service.upload(`/_editor/upload?${query}`, copyFile)) as Upload;
  const ok = await editor.run("asset.add", { files: [upload] });
  return ok ? upload.to : null;
}

/** Lists editable non-code project directories where AssetsPanel creates/organizes folders. */
export async function listAssetDirectories(
  editor: EditorService,
  _assetsFolder?: string,
): Promise<string[]> {
  const res = (await editor.service.post("/_editor/code/tree", {})) as {
    readonly entries?: readonly {
      readonly path: string;
      readonly kind: string;
      readonly readOnly?: boolean;
      readonly muted?: boolean;
    }[];
  } | null;
  if (!res || !Array.isArray(res.entries)) return [];
  return res.entries
    .filter(
      (entry) =>
        entry.kind === "dir" &&
        entry.readOnly !== true &&
        entry.muted !== true &&
        isAssetsDirectoryInScope(entry.path),
    )
    .map((entry) => entry.path);
}

/** Creates a directory in the project workspace via `/_editor/code/create` within AssetsPanel scope. */
export async function createAssetFolder(editor: EditorService, path: string): Promise<void> {
  if (!isAssetsDirectoryInScope(path)) {
    const message = panelsUxText.assets.invalidFolderScope(path);
    throw new UserError(message, message);
  }
  await editor.service.post("/_editor/code/create", { path, kind: "dir" });
}

/** Deletes a genuinely empty directory via strict `/_editor/code/rmdir`. */
export async function deleteEmptyFolder(editor: EditorService, path: string): Promise<void> {
  await editor.service.post("/_editor/code/rmdir", { path });
}

/** Updates `startScene` in `takten.json` preserving JSONC comments/formatting and triggers session activation check. */
export async function setStartScene(
  editor: EditorService,
  scenePath: string,
): Promise<"applied" | "deferred"> {
  const res = (await editor.service.post("/_editor/code/read", { file: "takten.json" })) as {
    readonly text?: string;
    readonly baseHash?: string | null;
    readonly hasBom?: boolean;
  };
  if (typeof res.text !== "string") {
    throw new UserError("Unable to read takten.json", "");
  }
  let nextText: string;
  try {
    nextText = updateJsoncTopLevelString(res.text, "startScene", scenePath);
  } catch (error) {
    throw new UserError(
      "Invalid takten.json format; cannot update startScene",
      error instanceof Error ? error.message : String(error),
    );
  }
  await editor.service.post("/_editor/code/save", {
    file: "takten.json",
    text: nextText,
    baseHash: res.baseHash ?? null,
    ...(res.hasBom !== undefined ? { hasBom: res.hasBom } : {}),
  });
  const rebuild = (await editor.service.post("/_editor/code/rebuild", {})) as {
    readonly pendingSave?: boolean;
  } | null;
  const hasUnsaved =
    editor.connection.state.status.unsaved.length > 0 || editor.unfinished.state.files.size > 0;
  return rebuild?.pendingSave || hasUnsaved ? "deferred" : "applied";
}

/** Why the project cannot take it; null if nothing is known against it. */
function refusalOf(editor: EditorService, { name, size }: File, folder: string): string | null {
  if (size > UPLOAD_LIMIT) return t.assets.tooLarge(bytesText(UPLOAD_LIMIT));
  const path = editor.assetPathOf(`${folder}/${name}`);
  if (path !== null && !canBeNamed(path)) return t.problems.reasons.notNameable;
  return documentKind(name) !== null ||
    ((name.endsWith(".json") || name.endsWith(".messages")) && editor.kindOf(name))
    ? t.assets.isDocument
    : null;
}

/** Puts files from outside the editor into `folder` as one step, those that the project can take. */
export async function addFiles(
  editor: EditorService,
  files: readonly File[],
  folder: string,
): Promise<string[]> {
  const uploads: Upload[] = [];
  for (const file of files) {
    try {
      const refusal = refusalOf(editor, file, folder);
      if (refusal !== null) throw new UserError(t.assets.uploadFailed(file.name), refusal);
      const query = new URLSearchParams({ name: file.name, folder });
      uploads.push((await editor.service.upload(`/_editor/upload?${query}`, file)) as Upload);
    } catch (error) {
      editor.report(error);
    }
  }
  const added = uploads.length > 0 && (await editor.run("asset.add", { files: uploads }));
  return added ? uploads.map(({ to }) => to) : [];
}

/** The folder of the assets folder that files go to while the panel shows `folder`. */
export function uploadFolder(editor: EditorService, folder: string): string {
  const assets = editor.project.assetsFolder.replace(/\/$/, "");
  return folder === assets || folder.startsWith(`${assets}/`) ? folder : assets;
}

/** Endings of types whose second half is not one. */
const ENDINGS: Readonly<Record<string, string>> = {
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/x-wav": "wav",
  "audio/vnd.wave": "wav",
  "image/svg+xml": "svg",
};

/** What every place that takes files does with those from outside: they go to the top of the assets folder. */
export function outsideFiles(editor: EditorService): OutsideFiles {
  const folder = uploadFolder(editor, "");
  const pathOf = (name: string) => `${folder}/${name}`;
  return {
    pathOf,
    pathsOf: (types) =>
      types.map((type) => pathOf(`file.${ENDINGS[type] ?? type.slice(type.indexOf("/") + 1)}`)),
    add: (files) => addFiles(editor, files, folder),
  };
}
