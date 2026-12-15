import type { WfcDef } from "@takten/procgen/tilemap";

import { Store, t, type EditorService } from "../../client/api";
import { titleOf } from "./model";
import {
  currentDrafts,
  followed,
  rowsWith,
  withRow,
  type Draft,
  type OpenRow,
  type ShownRow,
} from "./openRows";
import { cornerProblem, edgeLists, tidy, withEdges, type Constraint } from "./rulesModel";
import { writeRules } from "./sample";

const KEY = "takten-editor.wfcRows";

type EdgeLists = ReturnType<typeof edgeLists>;
/** What is ticked for the edges while a corner could have no tile, and what the file had then. Not kept for later. */
type Edges = Readonly<Record<string, { readonly inFile: string; readonly lists: EdgeLists }>>;
type Files = Readonly<Record<string, readonly OpenRow[]>>;

/** The unfinished requirements of all rule files, on this machine. */
export class KeptRows {
  readonly store: Store<{
    readonly files: Files;
    readonly drafts: Readonly<Record<string, readonly Draft[]>>;
    readonly edges: Edges;
  }>;
  private readonly key: string;

  constructor(private readonly editor: EditorService) {
    this.key = `${KEY}.${editor.project.name}`;
    this.store = new Store({
      files: JSON.parse(localStorage.getItem(this.key) ?? "{}") as Files,
      drafts: {},
      edges: {},
    });
  }

  private defOf(file: string): WfcDef | undefined {
    return this.editor.connection.state.data.get(file) as unknown as WfcDef | undefined;
  }

  rows(file: string): readonly ShownRow[] {
    const { files, drafts } = this.store.state;
    return rowsWith(this.defOf(file)?.constraints ?? [], files[file] ?? [], drafts[file]);
  }

  /** Changes the row at a place, adds one after the last, or removes it with null. */
  change(file: string, at: number, next: Constraint | null): void {
    const def = this.defOf(file);
    if (!def) return;
    const before = def.constraints ?? [];
    const { files, drafts } = this.store.state;
    const changed = withRow(before, files[file] ?? [], at, next, drafts[file]);
    this.store.set({ drafts: { ...drafts, [file]: changed.drafts } });
    this.keep({ ...files, [file]: changed.openRows });
    if (JSON.stringify(changed.inFile) === JSON.stringify(before)) return;
    void writeRules(this.editor, file, tidy({ ...def, constraints: changed.inFile }));
  }

  /** As ticked; the file may not have it yet. */
  edges(file: string, def: WfcDef): EdgeLists {
    const draft = this.store.state.edges[file];
    const inFile = edgeLists(def);
    return draft?.inFile === JSON.stringify(inFile) ? draft.lists : inFile;
  }

  changeEdges(file: string, def: WfcDef, lists: EdgeLists): void {
    const { [file]: _, ...others } = this.store.state.edges;
    if (cornerProblem(lists)) {
      const inFile = JSON.stringify(edgeLists(def));
      this.store.set({ edges: { ...others, [file]: { inFile, lists } } });
    } else {
      this.store.set({ edges: others });
      void writeRules(this.editor, file, withEdges(def, lists));
    }
    this.tell();
  }

  /** Returns the function that ends it. */
  follow(): () => void {
    const { connection } = this.editor;
    let last = connection.state.data;
    this.tell();
    return connection.subscribe(() => {
      const { data } = connection.state;
      if (data === last) return;
      last = data;
      this.followFiles();
      this.tell();
    });
  }

  private followFiles(): void {
    const { files } = this.store.state;
    const next = Object.fromEntries(
      Object.entries(files).map(([file, rows]) => {
        const def = this.defOf(file);
        return [file, def ? followed(def.constraints ?? [], rows) : rows];
      }),
    );
    if (Object.keys(files).some((file) => files[file] !== next[file])) this.keep(next);
  }

  private keep(files: Files): void {
    this.store.set({ files });
    // The next page cannot undo what was done on this one.
    const open = Object.entries(files).flatMap(([file, rows]) => {
      const left = rows.filter(({ isOpen }) => isOpen);
      return left.length > 0
        ? [[file, left.map((row) => ({ ...row, opens: null, closes: null }))] as const]
        : [];
    });
    localStorage.setItem(this.key, JSON.stringify(Object.fromEntries(open)));
    this.tell();
  }

  private tell(): void {
    const { files, drafts, edges } = this.store.state;
    const left = [
      ...new Set([files, drafts, edges].flatMap((table) => Object.keys(table))),
    ].flatMap((file) => {
      const def = this.defOf(file);
      if (!def) return [];
      const name = titleOf(file.slice(file.lastIndexOf("/") + 1));
      const open = files[file]?.filter(({ isOpen }) => isOpen) ?? [];
      const count = open.length + currentDrafts(def.constraints ?? [], drafts[file] ?? []).length;
      const texts = [
        ...(count > 0 ? [t.wfc.openRows(name, count)] : []),
        ...(cornerProblem(this.edges(file, def)) ? [t.wfc.openEdges(name)] : []),
      ];
      return texts.length > 0 ? [[file, texts.join("; ")] as const] : [];
    });
    this.editor.unfinished.set({ files: new Map(left) });
  }
}
