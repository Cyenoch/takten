import type { DataKind, DataRoot } from "@takten/commands";
import { documentKind, entitiesOf, prefabFile, textOf } from "@takten/scene";
import type { ClientState } from "./client";

export interface ContentSource {
  readonly kind:
    "ts" | "tsx" | "scene" | "prefab" | "asset" | "table" | "messages" | "generated" | "live";
  readonly owner: string;
  readonly edit: "source" | "command" | "regenerate" | "explicit promotion";
  readonly commands?: readonly string[];
  readonly format?: string;
  /** Instance id to shared source. A component.set on the instance writes the local override. */
  readonly occurrences?: Readonly<Record<string, string>>;
  readonly inputs?: readonly string[];
  readonly regenerate?: string;
}

export type ContentSources = Readonly<Record<string, ContentSource>>;

/** Resolve on the session host, where path predicates and registered commands are available. */
export function dataSource(file: string, format: DataKind, data: DataRoot): ContentSource {
  const imported = format.importSource?.(data);
  if (imported)
    return {
      kind: "generated",
      ...imported,
      edit: "explicit promotion",
      format: format.suffix,
      inputs: [imported.owner],
      regenerate: "takten types",
    };
  const kind = format.rowOrdered
    ? "table"
    : format.suffix.endsWith(".messages")
      ? "messages"
      : "asset";
  const commands = (format.commands ?? [])
    .map((command) => command.name)
    .filter((name) => !format.importCommands?.includes(name));
  commands.push(kind === "table" ? "table.patch" : kind === "messages" ? "i18n.patch" : "data.set");
  return {
    kind,
    owner: file,
    edit: "command",
    format: format.suffix,
    commands: [...new Set(commands)],
  };
}

/** Resolve occurrence links against the client's current documents, including unsaved edits. */
export function contentCatalog({
  catalog,
  documents,
}: Pick<ClientState, "catalog" | "documents">): ContentSources {
  const sources: Record<string, ContentSource> = { ...catalog.sources };
  const files = [...documents.keys()].sort();
  for (const file of files) {
    const occurrences: Record<string, string> = Object.create(null);
    for (const [id, entity] of Object.entries(entitiesOf(documents.get(file)!))) {
      const prefab = textOf(entity, "prefab");
      if (prefab !== undefined) occurrences[id] = prefabFile(prefab);
    }
    sources[file] = {
      kind: documentKind(file)!,
      owner: file,
      edit: "command",
      commands: ["entity.create", "component.set"],
      ...(Object.keys(occurrences).length > 0 && { occurrences }),
    };
  }
  const derived = (file: string, inputs: string[]) => {
    sources[file] = {
      kind: "generated",
      owner: "@takten/build",
      edit: "regenerate",
      inputs,
      regenerate: "takten types",
    };
  };
  derived(".takten/documents.ts", files);
  derived(
    ".takten/prefabs.ts",
    files.filter((file) => documentKind(file) === "prefab"),
  );
  const inputsOf = (kind: ContentSource["kind"]) =>
    Object.values(sources)
      .filter((source) => source.kind === kind)
      .map((source) => source.owner)
      .sort();
  const tables = inputsOf("table");
  if (tables.length) {
    derived(".takten/tables.ts", tables);
    derived(".takten/tables.data.ts", tables);
  }
  const messages = inputsOf("messages");
  if (messages.length) derived(".takten/messages.ts", messages);
  sources.World = { kind: "live", owner: "World", edit: "explicit promotion" };
  return sources;
}
