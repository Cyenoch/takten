import { createContext, useContext } from "react";

import type { ClientState } from "@takten/session/client";

import type { EditorService, Extensions, OpenDocument, UiState } from "./editor";
import { Store, useStore } from "./store";

const EMPTY_EXTENSIONS_STORE = new Store<Extensions>({
  panels: [],
  cards: new Map(),
  documentInspectors: [],
  fileKinds: [],
  dataFiles: [],
  actions: [],
  tools: [],
  handles: [],
  bounds: [],
  outlines: [],
  icons: [],
  itemNames: [],
  fieldControls: [],
  uiWritebacks: [],
});

const EditorContext = createContext<EditorService | null>(null);

export const EditorProvider = EditorContext.Provider;

export function useEditor(): EditorService {
  const editor = useContext(EditorContext);
  if (!editor) throw new Error("[editor] this component is rendered outside the editor");
  return editor;
}

export const useSession = <T>(select: (state: ClientState) => T): T =>
  useStore(useEditor().connection, select);

/** Files with changes that are not on disk. */
export function useUnsaved(): ReadonlySet<string> {
  const unsaved = useSession((state) => state.status.unsaved);
  const unfinished = useStore(useEditor().unfinished, (state) => state.files);
  return new Set([...unsaved, ...unfinished.keys()]);
}

export const useUi = <T>(select: (state: UiState) => T): T => useStore(useEditor().ui, select);

export const useExtensions = <T>(select: (state: Extensions) => T): T =>
  useStore(useEditor().extensions ?? EMPTY_EXTENSIONS_STORE, select);

/** The open document. A pose only changes field values; views that show them watch `editor.pose` with a selector. */
export function useDocument(): OpenDocument {
  const editor = useEditor();
  useSession((state) => state.documents);
  useUi((state) => state.file);
  useStore(editor.running, (state) => state.resolved);
  return editor.document;
}

/** The data files of the assets folder with this ending, as components and other files name them. */
export function useFiles(ending: string): readonly string[] {
  const editor = useEditor();
  const data = useSession((state) => state.data);
  return [...data.keys()]
    .filter((file) => file.endsWith(ending))
    .flatMap((file) => editor.assetPathOf(file) ?? []);
}
