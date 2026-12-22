import type { OwnedFileInfo } from "@takten/build";

import { isCodeEditableExtension } from "../code/store";

export const assets = {
  title: "Assets",
  search: "Search assets…",
  kind: "Type",
  commands: "Edit commands",
  arguments: "Command arguments (JSON)",
  runCommand: "Apply",
  allKinds: "All Types",
  otherKind: "Other Files",
  project: "Project",
  folder: "Folders",
  list: "Files",
  treeView: "Tree View",
  gridView: "Grid View",
  zoomIn: "Zoom In Thumbnails",
  zoomOut: "Zoom Out Thumbnails",
  emptyFolder: "Folder is empty",
  noMatch: "No matching files",
  create: "New",
  open: "Open",
  place: "Place in Scene",
  rename: "Rename",
  delete: "Delete",
  play: "Play",
  stop: "Stop",
  pixels: (width: number, height: number) => `${width} × ${height} px`,
  uses: "Used By",
  unused: "Not referenced in scenes or prefabs",
  codeLines: "Referenced in Code",
  oldName: (old: string) => `Old name ${old} is still referenced in code`,
  kinds: {
    tables: "Tables",
    i18n: "I18n Catalogs",
  },
  openOwnerFile: (name: string) => `Open ${name}`,
  inUse: (count: number) => `Used in ${count} ${count === 1 ? "place" : "places"}; cannot delete`,
  deleted: (name: string) => `Deleted ${name}`,
  undoHint: "⌘Z to undo",
  undoHintPlaying: "Stop playing, then press ⌘Z to undo",
  addFiles: "Add Files…",
  uploadFailed: (name: string) => `Failed to add ${name}`,
  tooLarge: (limit: string) => `Exceeds ${limit}`,
  isDocument: "Only media assets such as images and sounds can be added here",
} as const;

/** Localized presentation of a structured {@link OwnedFileInfo}. */
export interface OwnedFileText {
  /** Short single-line status label for the asset details metadata row. */
  readonly label: string;
  /** Full localized explanation for disabled action tooltips and delete-refusal notices. */
  readonly reason: string;
  /** Optional project-relative source or config file to open from the details row. */
  readonly jumpFile?: string;
}

const leafName = (path: string): string => {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? path : path.slice(slash + 1);
};

/** Formats a structured {@link OwnedFileInfo} into localized English UI copy. */
export function formatOwnedFile(info: OwnedFileInfo): OwnedFileText {
  switch (info.kind) {
    case "tables":
      return {
        label: `Managed by ${info.schemaFile}`,
        reason: `Managed by table schema ${info.schemaFile}; edit ${info.schemaFile} instead of renaming or deleting directly`,
        jumpFile: info.schemaFile,
      };
    case "i18n":
      return {
        label: `Managed by ${info.configFile}`,
        reason: `Managed by i18n config in ${info.configFile}; edit ${info.configFile} instead of renaming or deleting directly`,
        jumpFile: info.configFile,
      };
    case "override":
      return {
        label: `Managed by ${info.configFile}`,
        reason: `Target override catalog for "${info.target}" managed by ${info.configFile}; cannot rename or delete directly`,
        jumpFile: info.configFile,
      };
    case "compliance-alias":
      return {
        label: `Managed by ${info.configFile}`,
        reason: `Referenced by compliance alias for "${info.target}" in ${info.configFile}; cannot rename or delete directly`,
        jumpFile: info.configFile,
      };
    case "subpackage-entry":
      return {
        label: `Managed by ${info.configFile}`,
        reason: `Entry of code subpackage "${info.subpackage}" in ${info.configFile}; cannot rename or delete directly`,
        jumpFile: info.configFile,
      };
    case "generated-from":
      return {
        label: `Generated from ${leafName(info.source)}`,
        reason: `Generated from ${info.source}; filename stays synced with its source and cannot be renamed or deleted directly`,
        ...(isCodeEditableExtension(info.source) ? { jumpFile: info.source } : {}),
      };
    case "source-of-generated":
      return {
        label:
          info.tool === "aseprite"
            ? "Linked to exported images & animations"
            : "Linked to imported tilemap documents",
        reason:
          info.tool === "aseprite"
            ? "Exported images and animations depend on this file's name; cannot rename or delete directly"
            : "Imported tilemap documents depend on this file's name; cannot rename or delete directly",
      };
    case "referenced-by-map":
      return {
        label: `Referenced by maps in ${info.folder}`,
        reason: `Referenced by a map in ${info.folder}; update the reference in the map before renaming or deleting`,
      };
    case "custom":
      return {
        label: info.message,
        reason: info.message,
      };
  }
}

/** Formats a distinct localized label for a disabled action on a managed file. */
export const ownedActionLabel = (action: string, reason: string): string => `${action}: ${reason}`;

/** Names of its commands and drags. */
export const assetsCommands = {
  "asset.rename": "Rename file",
  "asset.add": "Add file",
  "asset.delete": "Delete file",
} as const;
