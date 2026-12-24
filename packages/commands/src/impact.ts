import {
  compareKeys,
  jsonEqual,
  mapComponentReferences,
  own,
  resolveWithSources,
  type ComponentRegistry,
  type DocumentSet,
  type FieldSource,
  type JsonValue,
} from "@takten/scene";
import { dependentsOf } from "./rename";

type ImpactKind = "changed" | "protected" | "ownership" | "added" | "removed";

export interface DependencyImpact {
  readonly kind: "changed";
  readonly file: string;
  readonly dependency: string;
  readonly definitions: readonly string[];
  readonly estimated: Readonly<Record<string, number>>;
}

export type ImpactItem = DependencyImpact | EntityImpact;

interface EntityImpact {
  readonly kind: ImpactKind;
  readonly file: string;
  readonly entity: string;
  readonly previousEntity?: string;
  readonly component?: string;
  readonly field?: string;
  readonly before?: JsonValue;
  readonly after?: JsonValue;
}

export interface ImpactOptions {
  readonly resume?: ImpactProgress;
  readonly limit?: number;
  readonly offset?: number;
  readonly maxEntities?: number;
  readonly signal?: AbortSignal;
}

interface ImpactProgress {
  readonly fileIndex: number;
  readonly entityIndex: number;
  readonly totals: EditImpact["totals"];
}

export interface EditImpact {
  readonly items: readonly ImpactItem[];
  readonly totals: Readonly<Record<ImpactKind, number>>;
  readonly complete: boolean;
  readonly nextOffset?: number;
  readonly resume?: ImpactProgress;
}

interface Comparison extends ImpactOptions {
  readonly dependencies: readonly DependencyImpact[];
  readonly before: DocumentSet;
  readonly after: DocumentSet;
  readonly registry: ComponentRegistry;
  readonly files: readonly string[];
  previous(file: string): string;
  rename(file: string, id: string): string;
}

function sameSource(a: FieldSource, b: FieldSource): boolean {
  if (a.kind === "default" || b.kind === "default") return a.kind === b.kind;
  return a.kind === b.kind && a.file === b.file && a.path === b.path;
}

/** Compare the final draft once per occurrence, including dependents of deleted or renamed files. */
export function compareImpact(input: Comparison): EditImpact {
  const { before, after, registry, files, previous, rename, signal } = input;
  signal?.throwIfAborted();
  const totals = {
    added: 0,
    removed: 0,
    changed: 0,
    protected: 0,
    ownership: 0,
    ...input.resume?.totals,
  };
  const items: ImpactItem[] = [];
  const offset = input.offset ?? 0;
  const limit = input.limit ?? 100;
  const affected = dependentsOf([before, after], new Set(files));
  const moved = new Set([...affected].map(previous).filter((file) => !after.has(file)));
  let matches = 0;
  let remaining = input.maxEntities ?? 100000;
  const add = (item: ImpactItem) => {
    totals[item.kind]++;
    if (matches++ >= offset && items.length < limit) items.push(item);
  };
  const report = (complete: boolean): EditImpact => ({
    items,
    totals,
    complete,
    ...(matches > offset + items.length && { nextOffset: offset + items.length }),
  });
  const ordered = [...affected].sort(compareKeys);
  for (let fileIndex = input.resume?.fileIndex ?? 0; fileIndex < ordered.length; fileIndex++) {
    const file = ordered[fileIndex]!;
    signal?.throwIfAborted();
    if (moved.has(file) && files.some((other) => other !== file && previous(other) === file))
      continue;
    const oldFile = previous(file);
    // Prefabs are definitions. Canonical changes to them are in the command report's ops.
    if (file.endsWith(".prefab")) continue;
    const from = before.has(oldFile) ? resolveWithSources(before, registry, oldFile) : undefined;
    const to = after.has(file) ? resolveWithSources(after, registry, file) : undefined;
    const renamed = new Map<string, string>();
    for (const id of from?.resolved.entities.keys() ?? []) renamed.set(rename(oldFile, id), id);
    const ids = new Set([...renamed.keys(), ...(to?.resolved.entities.keys() ?? [])]);
    const sorted = [...ids].sort(compareKeys);
    const start = fileIndex === input.resume?.fileIndex ? input.resume.entityIndex : 0;
    for (let entityIndex = start; entityIndex < sorted.length; entityIndex++) {
      signal?.throwIfAborted();
      if (remaining-- <= 0) return { ...report(false), resume: { fileIndex, entityIndex, totals } };
      const entity = sorted[entityIndex]!;
      const previousEntity = renamed.get(entity) ?? entity;
      const left = from?.resolved.entities.get(previousEntity);
      const right = to?.resolved.entities.get(entity);
      const at = { file, entity, ...(previousEntity !== entity && { previousEntity }) };
      if (!left || !right || !from || !to) {
        add({ ...at, kind: left ? "removed" : "added" });
        continue;
      }
      const changedOwner =
        previousEntity !== entity || Boolean(left.inherited) !== Boolean(right.inherited);
      if (changedOwner) {
        add({ ...at, kind: "ownership" });
      }
      for (const domain of [undefined, "presentation"] as const) {
        const beforeMap = domain ? left.presentation : left.components;
        const afterMap = domain ? right.presentation : right.components;
        if (!beforeMap && !afterMap) continue;
        const components = new Set([
          ...Object.keys(beforeMap ?? {}),
          ...Object.keys(afterMap ?? {}),
        ]);
        for (const component of [...components].sort(compareKeys)) {
          const a = own(beforeMap, component);
          const b = own(afterMap, component);
          if (!a || !b) {
            add({ ...at, ...(domain && { domain }), component, kind: a ? "removed" : "added" });
            continue;
          }
          const fields = new Set([...Object.keys(a), ...Object.keys(b)]);
          // A reference that followed a renamed part still targets the same occurrence.
          const mapped = mapComponentReferences(
            registry,
            component,
            b,
            (id) => renamed.get(id) ?? id,
          );
          for (const field of [...fields].sort(compareKeys)) {
            if (!registry.get(component)?.fields.has(field)) continue;
            const old = from.field(previousEntity, component, field, domain);
            const next = to.field(entity, component, field, domain);
            const values = {
              ...at,
              ...(domain && { domain }),
              component,
              field,
              before: old.effective,
              after: next.effective,
            };
            if (!jsonEqual(old.effective, next.effective)) {
              if (!jsonEqual(old.effective, own(mapped, field)))
                add({ ...values, kind: "changed" });
              continue;
            }
            if (changedOwner) continue;
            // Only the final source supplies the value. Earlier layers can change under an override.
            if (
              old.declaration.file !== next.declaration.file ||
              old.declaration.entity !== next.declaration.entity ||
              !sameSource(old.sources.at(-1)!, next.sources.at(-1)!)
            )
              add({ ...values, kind: "ownership" });
            else if (
              (old.inherited !== undefined &&
                next.inherited !== undefined &&
                !jsonEqual(old.inherited, next.inherited)) ||
              old.sources.length !== next.sources.length ||
              old.sources.some((source, index) => {
                const other = next.sources[index]!;
                return !sameSource(source, other) || !jsonEqual(source.value, other.value);
              })
            )
              add({ ...values, kind: "protected" });
          }
        }
      }
    }
  }
  const fileIndex = ordered.length;
  const start = input.resume?.fileIndex === fileIndex ? input.resume.entityIndex : 0;
  for (let entityIndex = start; entityIndex < input.dependencies.length; entityIndex++) {
    signal?.throwIfAborted();
    if (remaining-- <= 0) return { ...report(false), resume: { fileIndex, entityIndex, totals } };
    add(input.dependencies[entityIndex]!);
  }
  return report(true);
}
