import {
  eachReference,
  filesAt,
  findDataKind,
  type DataAsset,
  type DataKind,
  type DataRoot,
} from "@takten/commands";
import { isTargetPath } from "@takten/render";
import {
  documentKind,
  entitiesOf,
  jsonPointer,
  type ComponentRegistry,
  type DocumentSet,
  type EntitySource,
  type SourceDocument,
} from "@takten/scene";

import type { Problem } from "./editor";
import { t } from "./messages";

interface Use {
  readonly path: readonly string[];
  readonly asset: string;
  readonly projectFile?: DataAsset["projectFile"];
}

/** A font names the files of its styles too. */
const usesAt = (path: Use["path"], written: string): Use[] =>
  filesAt({ kind: "asset", written }, "").map((asset) => ({ path, asset }));

const missing = (
  file: string,
  uses: readonly Use[],
  assets: ReadonlySet<string>,
  above: readonly string[] = [],
  documents?: DocumentSet,
): Problem[] =>
  uses
    .filter(({ asset, projectFile }) =>
      projectFile
        ? projectFile !== "source" &&
          (documentKind(asset) !== projectFile || !documents?.has(asset))
        : !assets.has(asset),
    )
    .map(({ path, asset }) => ({
      file,
      path: jsonPointer([...above, ...path]),
      message: t.problems.missingAsset(asset),
      severity: "warning",
    }));

const namedIn = new WeakMap<
  DataRoot,
  { readonly kind: DataKind | undefined; readonly uses: readonly Use[] }
>();

/** The same for a data file, e.g. a tile set or managed CSV table. */
export function missingInData(
  kinds: readonly DataKind[],
  file: string,
  data: DataRoot,
  assets: ReadonlySet<string>,
  documents?: DocumentSet,
): readonly Problem[] {
  const kind = findDataKind(kinds, file);
  const cached = namedIn.get(data);
  let uses: readonly Use[];
  if (cached && cached.kind === kind) {
    uses = cached.uses;
  } else {
    uses = (kind?.assets?.(data) ?? [])
      .filter(({ asset }) => asset !== "")
      .flatMap(({ path, asset, projectFile }) =>
        projectFile ? [{ path, asset, projectFile }] : usesAt(path, asset),
      );
    namedIn.set(data, { kind, uses });
  }
  return missing(file, uses, assets, [], documents);
}

/** An entity that did not change is the same object as before, and a drag changes only a few of thousands. */
const usesOf = new WeakMap<EntitySource, readonly Use[]>();

function usesIn(registry: ComponentRegistry, document: SourceDocument): readonly Use[] {
  const uses: Use[] = [];
  const documents = new Map([["", document]]);
  eachReference({ documents, data: new Map(), registry, kindOf: () => undefined }, (reference) => {
    // A prefab that is not there is an error of the document.
    if (reference.kind !== "asset") return;
    if (isTargetPath(reference.written)) {
      const [component, field] = reference.use.field.split(".");
      const type = registry.get(component!)?.fields.get(field!);
      const item = type?.kind === "list" ? type.item : type;
      if (item?.kind === "asset" && item.asset === "texture") return;
    }
    uses.push(...usesAt(reference.path, reference.written));
  });
  return uses;
}

/** Where a document itself names a file that is not in the assets folder. The game runs without it. */
export function missingAssets(
  registry: ComponentRegistry,
  file: string,
  document: SourceDocument,
  assets: ReadonlySet<string>,
): readonly Problem[] {
  const ofEntities = Object.entries(entitiesOf(document)).flatMap(([id, entity]) => {
    let uses = usesOf.get(entity);
    if (!uses) {
      const alone = usesIn(registry, { entities: { "": entity } });
      uses = alone.map(({ path, asset }) => ({ path: path.slice(2), asset }));
      usesOf.set(entity, uses);
    }
    return missing(file, uses, assets, ["entities", id]);
  });
  return [...ofEntities, ...missing(file, usesIn(registry, { ...document, entities: {} }), assets)];
}
