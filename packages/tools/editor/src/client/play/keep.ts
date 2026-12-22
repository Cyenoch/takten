import { locate, type CommandCall } from "@takten/commands";
import {
  fieldWriteError,
  jsonEqual,
  own,
  prefabFile,
  prefabsUsedBy,
  type ComponentMap,
  type ResolvedDocument,
} from "@takten/scene";
import { Transform2D } from "@takten/transform";

import { fieldChanges, type FieldChange } from "../changes";
import type { EditorService } from "../editor";
import { t } from "../messages";
import { entityName, isSpawned } from "../tree";
import { componentName, fieldValue } from "../values";
import { latestEdits, type FieldValues, type InitialEntityOp, type PlayEdit } from "./edits";

interface Write extends FieldValues {
  readonly file: string;
}

/** Values of one line in the properties, e.g. both of a position, or an initial entity op. */
export interface KeepRow extends FieldChange {
  readonly key: string;
  readonly edits: readonly PlayEdit[];
  readonly rewound: boolean;
  /** Why it cannot be kept, although the others of its group can; null if it can. */
  readonly lost: string | null;
  /** What keeping it sets: in the scene, and in the prefab if it goes there. */
  readonly writes: readonly Write[];
  /** Explicit entity lifecycle command (`entity.create` / `entity.delete`) for `R-14` initial edits. */
  readonly command?: CommandCall;
}

/** The values of one component of one entity that its scene does not have. */
export interface KeepGroup {
  readonly key: string;
  /** What the interface calls the entity. */
  readonly name: string;
  readonly title: string;
  /** Why they cannot be kept; null if they can. */
  readonly lost: string | null;
  /** They can go there instead of into the scene. */
  readonly prefab: string | null;
  /** They do. */
  readonly intoPrefab: boolean;
  readonly rows: readonly KeepRow[];
}

type Documents = Pick<EditorService, "registry" | "connection" | "sourceDocument">;

const groupBy = <T>(list: readonly T[], keyOf: (item: T) => string) => {
  const groups = new Map<string, T[]>();
  for (const item of list) {
    const group = groups.get(keyOf(item));
    if (group) group.push(item);
    else groups.set(keyOf(item), [item]);
  }
  return groups;
};

/** The prefab that an entity of a scene comes from. */
interface Origin {
  readonly document: ResolvedDocument;
  /** What the entity is called there. */
  readonly entity: string;
  /** What names of the prefab begin with in the scene. */
  readonly prefix: string;
}

/** Null if the prefab does not have the entity. */
function nameIn({ document, prefix }: Origin, entity: string): string | null {
  const name = entity.startsWith(prefix) ? entity.slice(prefix.length) : "";
  return document.entities.has(name) ? name : null;
}

/** Why a value that refers to `target` cannot be kept in the scene and the prefab it goes into; null if it can. */
function lostReference(
  target: string,
  scene: ResolvedDocument,
  into: Origin | null,
  createdTargets?: ReadonlySet<string>,
  deletedTargets?: ReadonlySet<string>,
): string | null {
  if (isSpawned(target)) return t.play.lost.spawned;
  if (deletedTargets?.has(target)) return t.play.lost.gone;
  if (!scene.entities.has(target) && !createdTargets?.has(target)) return t.play.lost.gone;
  return into && nameIn(into, target) === null ? t.play.lost.outside : null;
}

function opCommand(op: InitialEntityOp): CommandCall {
  if (op.kind === "create") {
    return {
      name: "entity.create",
      input: {
        file: op.file,
        entity: op.entity,
        ...(op.parent !== undefined && op.parent !== null ? { parent: op.parent } : {}),
        ...(op.preset !== undefined ? { preset: op.preset } : {}),
        ...(Object.keys(op.components).length > 0 ? { components: op.components } : {}),
      },
    };
  }
  return {
    name: "entity.delete",
    input: { file: op.file, entity: op.entity },
  };
}

/**
 * Compared with what is in the scenes now, which may have changed since the game started. `prefabs` has the one that a
 * person has chosen for a group. If the entity is not from it any more, only the scene is left.
 */
export function keepGroups(
  editor: Documents,
  list: readonly PlayEdit[],
  prefabs: Readonly<Record<string, string>>,
  ops: readonly InitialEntityOp[] = [],
): readonly KeepGroup[] {
  const { registry } = editor;
  const { documents } = editor.connection.state;

  const createdByFile = new Map<
    string,
    Map<string, Extract<InitialEntityOp, { kind: "create" }>>
  >();
  const deletedByFile = new Map<string, Set<string>>();
  for (const op of ops) {
    if (op.kind === "create") {
      const map = createdByFile.get(op.file) ?? new Map();
      map.set(op.entity, op);
      createdByFile.set(op.file, map);
    } else {
      const set = deletedByFile.get(op.file) ?? new Set<string>();
      set.add(op.entity);
      deletedByFile.set(op.file, set);
    }
  }

  const opGroups: KeepGroup[] = ops.map((op): KeepGroup => {
    const source = documents.get(op.file);
    const scene = source ? editor.sourceDocument(op.file) : null;
    const createdInFile = createdByFile.get(op.file);
    let lost: string | null = null;
    if (!scene) {
      lost = t.play.lost.gone;
    } else if (op.kind === "create") {
      if (scene.entities.has(op.entity) || scene.instances.has(op.entity)) {
        lost = t.play.lost.exists;
      } else if (
        op.parent !== undefined &&
        op.parent !== null &&
        !scene.entities.has(op.parent) &&
        !createdInFile?.has(op.parent)
      ) {
        lost = t.play.lost.gone;
      }
    } else if (!scene.entities.has(op.entity) && !scene.instances.has(op.entity)) {
      lost = t.play.lost.gone;
    }

    const label = op.kind === "create" ? t.play.entityCreate : t.play.entityDelete;
    const name = scene && op.kind === "delete" ? entityName(scene, op.entity) : op.entity;
    const key = `op:${op.kind}:${op.file}:${op.entity}`;
    const command = opCommand(op);
    return {
      key,
      name,
      title: `${name} · ${label}`,
      lost,
      prefab: null,
      intoPrefab: false,
      rows: [
        {
          fields: [op.entity],
          label,
          before: op.kind === "delete" ? op.entity : null,
          after: op.kind === "create" ? op.entity : null,
          key,
          edits: [],
          rewound: false,
          lost: null,
          writes: [],
          command,
        },
      ],
    };
  });

  // A later step override must never replace the promotable initial edit of that field.
  const initial = latestEdits(list.filter((edit) => edit.scope?.kind !== "step-override"));
  const steps = latestEdits(list.filter((edit) => edit.scope?.kind === "step-override"));
  const components = groupBy([...initial, ...steps], (e) => {
    const key = [e.file, e.entity, e.component].join(" ");
    return e.scope?.kind === "step-override" ? `${key} step` : key;
  });
  const editGroups = [...components].flatMap(([key, edits]): KeepGroup[] => {
    const { file, entity: id, component } = edits[0] as PlayEdit;
    const source = documents.get(file);
    const scene = source && editor.sourceDocument(file);
    const createdOp = createdByFile.get(file)?.get(id);
    const isDeleted = deletedByFile.get(file)?.has(id) ?? false;
    const entity = scene?.entities.get(id);
    const createdComponents: ComponentMap | undefined = createdOp
      ? {
          ...(createdOp.preset ? registry.preset(createdOp.preset)?.components : {}),
          ...createdOp.components,
        }
      : undefined;
    const has = own(entity?.components, component) ?? own(createdComponents, component);
    const type = registry.get(component);
    const valueOf = (field: string) => fieldValue(type, has, field);
    const open = edits.filter(({ field, value }) => !has || !jsonEqual(valueOf(field), value));
    const lost = isDeleted
      ? t.play.lost.gone
      : has
        ? null
        : isSpawned(id)
          ? t.play.lost.spawned
          : t.play.lost.gone;
    const name = scene && !isSpawned(id) && !createdOp ? entityName(scene, id) : id;

    const at = source && locate(source, id);
    const inherits = own(entity?.inherited ?? undefined, component) !== undefined;
    const from = inherits && at?.kind === "inherited" ? at : null;
    const into: Origin | null =
      from && own(prefabs, key) === from.prefab
        ? {
            document: editor.sourceDocument(prefabFile(from.prefab)),
            entity: from.key,
            prefix: id.slice(0, id.length - from.key.length),
          }
        : null;
    const refersTo = ({ field, value }: PlayEdit) =>
      type?.fields.get(field)?.kind === "entity" && typeof value === "string" ? value : null;
    const createdTargets = new Set(createdByFile.get(file)?.keys() ?? []);
    const deletedTargets = deletedByFile.get(file);
    const lostOf = (edit: PlayEdit) => {
      const denied = type && fieldWriteError(type, edit.field, "promotion");
      if (denied) return denied;
      if (edit.scope?.kind === "step-override") return t.play.stepOverrideTag;
      const target = refersTo(edit);
      return scene && target !== null
        ? lostReference(target, scene, into, createdTargets, deletedTargets)
        : null;
    };
    const writesOf = (these: readonly PlayEdit[]): readonly Write[] => {
      const fields = Object.fromEntries(these.map(({ field, value }) => [field, value]));
      const inScene = { file, entity: id, component, fields };
      if (!into) return [inScene];
      const there = these.map((edit) => {
        const target = refersTo(edit);
        return [edit.field, target === null ? edit.value : nameIn(into, target)] as const;
      });
      const { document, entity: inside } = into;
      const values = Object.fromEntries(there);
      return [inScene, { file: document.file, entity: inside, component, fields: values }];
    };

    // What was rewound and what was not have a tick each.
    const rows = [false, true].flatMap((rewound): KeepRow[] => {
      const these = open.filter((edit) => edit.rewound === rewound);
      const values = new Map(
        these.map(({ field, value }) => [field, [has && valueOf(field), value] as const]),
      );
      return fieldChanges(registry, component, values, !has).map((change) => {
        const own = these.filter(({ field }) => change.fields.includes(field));
        return {
          ...change,
          key: `${key} ${change.fields.join(" ")}`,
          edits: own,
          rewound,
          lost: lost ? null : (own.map(lostOf).find((reason) => reason !== null) ?? null),
          writes: writesOf(own),
        };
      });
    });
    if (rows.length === 0) return [];
    const title = `${name} · ${componentName(registry, component)}`;
    const prefab = from?.prefab ?? null;
    return [{ key, name, title, lost, prefab, intoPrefab: into !== null, rows }];
  });

  return [...opGroups, ...editGroups];
}

/**
 * What a person most likely wants of what a game has changed: what they set themselves, and where something ended up.
 * The rest passes, like a speed or a cooldown.
 */
export function isWanted({ edits }: KeepRow, set: readonly PlayEdit[]): boolean {
  return edits.some(
    (edit) =>
      edit.component === Transform2D.name ||
      set.some((own) =>
        (["file", "entity", "component", "field"] as const).every((key) => own[key] === edit[key]),
      ),
  );
}

/**
 * Rows that would write different values into the same field of a prefab, with the names of the other entities. The
 * prefab can only have one of them.
 */
export function prefabClashes(
  chosen: readonly Pick<KeepGroup, "name" | "rows">[],
): ReadonlyMap<string, readonly string[]> {
  const all = chosen.flatMap(({ name, rows }) =>
    rows.flatMap((row) =>
      row.writes.flatMap(({ file, entity, component, fields }) =>
        Object.entries(fields).map(([field, value]) => {
          return { row, name, value, place: [file, entity, component, field].join(" ") };
        }),
      ),
    ),
  );
  const clashes = new Map<string, readonly string[]>();
  for (const { row, value, place } of all) {
    const others = all.filter((o) => o.place === place && !jsonEqual(o.value, value));
    if (others.length === 0) continue;
    const names = [...(clashes.get(row.key) ?? []), ...others.map((other) => other.name)];
    clashes.set(row.key, [...new Set(names)]);
  }
  return clashes;
}

/**
 * In the order in which they have to run: `entity.create` (parents before children), then `component.set`
 * (prefabs before the files that use them), then `entity.delete`.
 */
export function keepCommands(
  { connection, registry }: Documents,
  rows: readonly KeepRow[],
): readonly CommandCall[] {
  const { documents } = connection.state;
  const creates: CommandCall[] = [];
  const deletes: CommandCall[] = [];
  for (const row of rows) {
    for (const edit of row.edits) {
      const type = registry.get(edit.component);
      const denied = type
        ? fieldWriteError(type, edit.field, "promotion")
        : `unknown component "${edit.component}"`;
      const reason =
        denied ?? (edit.scope?.kind === "step-override" ? t.play.stepOverrideTag : row.lost);
      if (reason) throw new Error(`${edit.file}: entity "${edit.entity}": ${reason}`);
    }
    if (!row.command) continue;
    if (row.command.name === "entity.create") creates.push(row.command);
    else if (row.command.name === "entity.delete") deletes.push(row.command);
  }
  const createInputOf = (cmd: CommandCall) =>
    cmd.input as { readonly file: string; readonly entity: string; readonly parent?: string };
  const createdDepth = (cmd: CommandCall, seen = new Set<string>()): number => {
    const { file, entity, parent } = createInputOf(cmd);
    if (!parent || seen.has(entity)) return 0;
    const parentCmd = creates.find((c) => {
      const ci = createInputOf(c);
      return ci.file === file && ci.entity === parent;
    });
    if (!parentCmd) return 0;
    seen.add(entity);
    return 1 + createdDepth(parentCmd, seen);
  };
  creates.sort((a, b) => createdDepth(a) - createdDepth(b));

  const writes = groupBy(
    rows.flatMap((row) => row.writes),
    ({ file }) => file,
  );
  const files = new Set<string>();
  const visit = (file: string) => {
    if (files.has(file)) return;
    const document = documents.get(file);
    if (document) prefabsUsedBy(document).forEach(visit);
    files.add(file);
  };
  [...writes.keys()].forEach(visit);
  const sets: CommandCall[] = [...files].flatMap((file) =>
    (writes.get(file) ?? []).map((input) => ({ name: "component.set", input })),
  );
  return [...creates, ...sets, ...deletes];
}
