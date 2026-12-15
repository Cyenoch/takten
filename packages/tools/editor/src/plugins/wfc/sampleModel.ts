import type { Rect } from "@takten/math";
import type { TileSymmetry, WfcDef } from "@takten/procgen/tilemap";
import type { JsonObject } from "@takten/scene";
import {
  copyPattern,
  EMPTY,
  unpackCell,
  writePattern,
  type Pattern,
  type TileSet,
} from "@takten/tilemap";

import type { EditorService } from "../../client/editor";
import type { PendingKeys } from "../../client/pending";
import type { LayerTarget } from "../tilemap/model";

const RULES_SUFFIX = ".wfc.json";

/** Active WFC sampling draft owning every input that defines the sample; replaced on open, edit, or submit. */
export interface SampleDraft {
  readonly name: string;
  readonly region: Rect;
  /** Target rules file to append to, or null when no rules file is chosen. */
  readonly targetRules: string | null;
}

export const sameRect = (a: Rect, b: Rect): boolean =>
  a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

/** Returns a fresh `SampleDraft` when any sample-defining input changes, or the same reference if unchanged. */
export function editSampleDraft(
  current: SampleDraft,
  patch: {
    readonly name?: string;
    readonly region?: Rect;
    readonly targetRules?: string | null;
  },
): SampleDraft {
  const name = patch.name ?? current.name;
  const region = patch.region ?? current.region;
  const targetRules = patch.targetRules !== undefined ? patch.targetRules : current.targetRules;
  if (
    name === current.name &&
    sameRect(region, current.region) &&
    targetRules === current.targetRules
  ) {
    return current;
  }
  return { name, region: { ...region }, targetRules };
}

export interface WfcCapabilities {
  /** `.wfc.json` files are registered in `dataKinds`. */
  readonly hasRulesKind: boolean;
  /** Rules files can be modified (`document.write` on `.wfc.json`). */
  readonly canEditRules: boolean;
  /** New `.wfc.json` files can be created from painted regions (`wfc.createRules`). */
  readonly canCreateRules: boolean;
  /** Samples can be appended to `.wfc.json` files (`wfc.addSamples`). */
  readonly canAddSamples: boolean;
  /** Generated tiles can be written back to a map layer (`tilemap.paint`). */
  readonly canApply: boolean;
  /** Whether the WFC editor plugin should activate for this project. */
  readonly enabled: boolean;
}

/** Evaluates per-action WFC availability from the project's single validated command catalog and data formats. */
export function wfcCapabilities(project: {
  readonly dataKinds: readonly { readonly suffix: string }[];
  readonly commands: ReadonlySet<string>;
}): WfcCapabilities {
  const hasRulesKind = project.dataKinds.some((kind) => kind.suffix === RULES_SUFFIX);
  const canEditRules = hasRulesKind && project.commands.has("document.write");
  const canCreateRules = hasRulesKind && project.commands.has("wfc.createRules");
  const canAddSamples = hasRulesKind && project.commands.has("wfc.addSamples");
  const canApply = project.commands.has("tilemap.paint");
  return {
    hasRulesKind,
    canEditRules,
    canCreateRules,
    canAddSamples,
    canApply,
    enabled:
      hasRulesKind ||
      project.commands.has("wfc.createRules") ||
      project.commands.has("wfc.addSamples") ||
      project.commands.has("wfc.generate"),
  };
}

export type SymmetryFinder = (
  editor: EditorService,
  tileset: TileSet,
  patterns: readonly Pattern[],
) => Promise<Readonly<Record<string, TileSymmetry>>>;

const hasTurned = (cells: Iterable<number>): boolean =>
  [...cells].some((cell) => cell !== EMPTY && unpackCell(cell).transform !== 0);

/** Whether the rules are made from samples. */
export const canLearn = (editor: EditorService, path: string): boolean => {
  const def = editor.connection.state.data.get(editor.assetFileOf(path));
  return def !== undefined && (def as unknown as WfcDef).model !== "terrains";
};

export const writeRules = (editor: EditorService, file: string, def: WfcDef): Promise<boolean> =>
  editor.run("document.write", { file, document: def as unknown as JsonObject });

/** Rules that make more of what is painted in the region. Null if the service refused them. */
export async function createRules(
  editor: EditorService,
  target: LayerTarget,
  region: Rect,
  name: string,
  findSymmetries: SymmetryFinder,
): Promise<string | null> {
  const path = `${name}${RULES_SUFFIX}`;
  const file = editor.assetFileOf(path);
  const pattern = copyPattern(target.layer, target.tileset.grid, region);
  // Where tiles are turned by hand, others may be turned as well.
  const turns = hasTurned(Array.from(pattern.cells));
  const symmetric = turns ? await findSymmetries(editor, target.tileset, [pattern]) : {};
  const ok = await editor.run("wfc.createRules", {
    file,
    tileset: target.layer.tileset,
    samples: [writePattern(pattern)],
    turns,
    symmetric,
  });
  return ok ? path : null;
}

/** Also learns from these parts of the map via the atomic `wfc.addSamples` command. */
export async function addSamplesWith(
  editor: EditorService,
  target: LayerTarget,
  regions: readonly Rect[],
  path: string,
  findSymmetries: SymmetryFinder,
): Promise<string | null> {
  const file = editor.assetFileOf(path);
  const added = regions.map((region) => copyPattern(target.layer, target.tileset.grid, region));
  const initial = editor.connection.state.data.get(file) as unknown as WfcDef | undefined;
  const turns = initial !== undefined && (initial.turn === true || initial.mirror === true);
  const symmetric = turns ? await findSymmetries(editor, target.tileset, added) : {};
  const ok = await editor.run("wfc.addSamples", {
    file,
    samples: added.map(writePattern),
    symmetric,
  });
  return ok ? path : null;
}

export interface SampleGenerator {
  readonly pendingWrites: PendingKeys;
  beginSampleSubmit(): SampleDraft | null;
  finishSampleSubmit(draft: SampleDraft, path: string): void;
}

/** Runs a WFC sample write (create or append) and applies its result only to the submitting draft. */
export async function submitSampleWrite(
  editor: Pick<EditorService, "report">,
  generator: SampleGenerator,
  key: string,
  work: () => Promise<string | null>,
): Promise<void> {
  if (generator.pendingWrites.has(key)) return;
  const draft = generator.beginSampleSubmit();
  if (!draft) return;
  await generator.pendingWrites.run(key, async () => {
    try {
      const made = await work();
      if (made !== null) generator.finishSampleSubmit(draft, made);
    } catch (error: unknown) {
      editor.report(error);
    }
  });
}
