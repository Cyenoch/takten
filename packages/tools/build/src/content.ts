import type { AnimationData } from "@takten/animation";
import {
  dataEqual,
  findDataKind,
  type DataKind,
  type DataRoot,
  type DataSet,
  type DataValue,
} from "@takten/commands";
import { hashString } from "@takten/math";
import {
  contentHash,
  documentKind,
  type ComponentRegistry,
  type DocumentSet,
  type SceneData,
  type SceneTarget,
  type SceneSelection,
} from "@takten/scene";

import { withAskedScene } from "./runtime/runHashes";

interface AssetCapture {
  readonly data: DataSet;
  readonly dataKinds: readonly DataKind[];
  readonly assetsFolder: string;
  readonly scenes: Readonly<Record<string, SceneData>>;
}

/** Capture only the data and presentation fields that a project explicitly reads in fixed steps. */
export function captureSimulationAssets({ data, dataKinds, assetsFolder, scenes }: AssetCapture) {
  const declarations = dataKinds.flatMap((kind) => {
    const declaration = kind.simulationAssets;
    if (!declaration) return [];
    if (!kind.runtimeContent) throw new Error("[build] missing runtimeContent for " + kind.suffix);
    return [
      {
        kind,
        declaration,
        runtimeContent: kind.runtimeContent.bind(kind),
        sources: new Set(declaration.sources),
      },
    ];
  });
  if (!declarations.length) return;
  const placements = new Map<string, DataValue[]>();
  for (const file of Object.keys(scenes).sort()) {
    const parts = declarations.flatMap(({ declaration, sources }) => {
      const inputs = declaration.placements(scenes[file]!);
      for (const part of inputs) if (part.source !== null) sources.add(part.source);
      return inputs;
    });
    if (parts.length) placements.set(file, parts);
  }
  const files: { file: string; content: DataValue; runtimeContent(data: DataRoot): DataValue }[] =
    [];
  for (const { kind, sources, runtimeContent } of declarations) {
    for (const source of sources) {
      const file = assetsFolder + source;
      const value = data.get(file);
      if (!value || findDataKind(dataKinds, file) !== kind)
        throw new Error(`[build] missing simulation input for ${kind.suffix}: ${file}`);
      files.push({ file, content: runtimeContent(value), runtimeContent });
    }
  }
  return {
    files: files.sort((a, b) => compareKeys(a.file, b.file)),
    placements,
    compatibleScene(next: SceneData) {
      const parts = declarations.flatMap(({ declaration }) => declaration.placements(next));
      return dataEqual(placements.get(next.file) ?? [], parts);
    },
  };
}

export interface RunContent {
  readonly simulation?: ReturnType<typeof captureSimulationAssets>;
  readonly navigation3D?: Readonly<Record<string, { readonly digest: string }>>;
  readonly documents: DocumentSet;
  readonly registry: ComponentRegistry;
  /** What `compileAnimations` returns. */
  readonly animations: Readonly<Record<string, AnimationData>>;
  /** Canonical runtime rows per table (sorted by `$row, id`, stripped of `$row` and `devNote`). */
  readonly tables?: Readonly<Record<string, readonly Readonly<Record<string, unknown>>[]>>;
  /** Effective source messages (with target overlay) + all effective translations, keyed by locale. */
  readonly messages?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Of `takten.json`. */
  readonly startScene: SceneTarget;
  /** If the run was asked to begin in one, see `GameStart`. The game starts in another way then, also in `startScene`. */
  readonly scene?: SceneSelection | undefined;
}

const compareKeys = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Identifies the content a run can use, for recordings: the start scene, all scenes, prefabs,
 * animations, lists of names, declared simulation assets, runtime table rows and effective locale catalogs.
 * Runs in browsers too, so that the editor and the command line agree.
 */
export function runContentHash({
  documents,
  simulation,
  navigation3D,
  registry,
  animations,
  tables,
  messages,
  startScene,
  scene,
}: RunContent): string {
  const files = [...documents.keys()].filter((file) => documentKind(file) !== null).sort();
  const sortedTables =
    tables && Object.keys(tables).length > 0
      ? Object.keys(tables)
          .sort(compareKeys)
          .map((name) => [name, tables[name]])
      : undefined;
  const sortedMessages =
    messages && Object.keys(messages).length > 0
      ? Object.keys(messages)
          .sort(compareKeys)
          .map((locale) => {
            const catalog = messages[locale]!;
            return [
              locale,
              Object.keys(catalog)
                .sort(compareKeys)
                .map((key) => [key, catalog[key]]),
            ];
          })
      : undefined;
  const target = scene ?? startScene;
  const parts: unknown[] = [
    typeof target === "string" ? target : null,
    files.map((file) => [file, contentHash(documents, registry, file)]).filter(([, hash]) => hash),
    Object.keys(animations)
      .sort()
      .map((path) => [path, animations[path]]),
    registry.nameLists,
  ];
  if (registry.geometry3D?.fingerprint) parts.push(registry.geometry3D.fingerprint);
  if (navigation3D && Object.keys(navigation3D).length)
    parts.push(
      Object.keys(navigation3D)
        .sort()
        .map((k) => [k, navigation3D[k]!.digest]),
    );
  if (sortedTables !== undefined || sortedMessages !== undefined) {
    parts.push(sortedTables ?? [], sortedMessages ?? []);
  }
  if (simulation && (simulation.files.length || simulation.placements.size)) {
    const files = simulation.files.map(({ file, content }) => [file, content]);
    parts.push({ files, placements: [...simulation.placements] });
  }
  const text = JSON.stringify(parts);
  const hash = [0, 1].map((seed) => hashString(text, seed).toString(16).padStart(8, "0")).join("");
  return withAskedScene(hash, typeof scene === "string" ? scene : undefined);
}
