import {
  decodeDocument,
  eachComponentIn,
  isLocalId,
  isObject,
  jsonPointer,
  fieldWriteError,
  layerOf,
  own,
  prefabFile,
  textOf,
  type Diagnostic,
  type FieldType,
  type EntityDomain,
  type JsonObject,
  type JsonValue,
  type PresetType,
} from "@takten/scene";
import { Schema } from "effect";

import { defineCommand } from "./command";
import {
  expectedValueMatches,
  expectedValueOf,
  expectedValueSchema,
  getData,
  type DataRoot,
} from "./data";
import type { Draft } from "./draft";
import { checkFields, componentType, ownComponentPath, setFields, type FieldValues } from "./edit";
import { CommandError } from "./errors";
import { eachOwnSource, locate, notAllowed, notFound, targetEntity } from "./locate";
import { renameEntity } from "./rename";
import { checkInheritance, localUnder } from "./transform";

const file = Schema.String.annotate({
  description: "Document file, e.g. scenes/room-1.scene",
});

const ID_RULE = 'use letters, digits, "-" and "_", beginning with a letter or digit';
const entity = Schema.String.annotate({
  description:
    "Stable id in that document, e.g. door-1 or slime-a/eye; an instance stands for its root",
});
const component = Schema.String;
const domain = Schema.optionalKey(Schema.Literals(["game", "presentation"]));
const fields = Schema.Record(Schema.String, Schema.Json).annotate({
  description: "Field values as documents write them: enum names, asset paths, entity ids",
});

export function assertIdFree(draft: Draft, path: string, id: string): void {
  const { entities, instances } = draft.resolve(path);
  const at = locate(draft.document(path), id);
  if (entities.has(id) || instances.has(id) || at?.kind === "own") {
    throw new CommandError({ code: "ID_TAKEN", message: `${path} already has an entity "${id}"` });
  }
}

/** Splits the id of an entity inside an instance, `slime-a/hat`, into the instance and the rest. */
function container(
  draft: Draft,
  path: string,
  id: string,
): { layer: string[]; prefix: string } | null {
  const doc = draft.document(path);
  const cut = id.lastIndexOf("/");
  if (cut < 0) return textOf(doc, "base") === undefined ? null : { layer: [], prefix: "" };
  const instance = id.slice(0, cut);
  const at = locate(doc, instance);
  if (at?.kind === "own" && textOf(at.source, "prefab") !== undefined) {
    return { layer: [...at.path], prefix: `${instance}/` };
  }
  throw notAllowed(
    path,
    [],
    `cannot create "${id}": "${instance}" is not a prefab instance that ${path} created`,
  );
}

/** `parent` as the document stores it: relative to the instance for an entity added to one. */
function storedParent(draft: Draft, path: string, parent: string, prefix: string): string {
  const { entities, instances } = draft.resolve(path);
  if (!entities.has(parent) && !instances.has(parent)) throw notFound(path, parent);
  if (prefix === "") return parent;
  const target = instances.get(parent) ?? parent;
  if (target.startsWith(prefix)) return target.slice(prefix.length);
  throw notAllowed(path, [], `the parent must be inside the instance "${prefix.slice(0, -1)}"`);
}

export function createEntity(
  draft: Draft,
  path: string,
  id: string,
  parent: string | undefined,
  content: JsonObject,
): void {
  assertIdFree(draft, path, id);
  const inside = container(draft, path, id);
  const key = inside ? id.slice(inside.prefix.length) : id;
  if (!isLocalId(key)) {
    const message = `"${key}" is not a valid id: ${ID_RULE}`;
    throw new CommandError({
      code: "INVALID_INPUT",
      message,
      issues: [
        {
          file: path,
          path: jsonPointer(inside ? [...inside.layer, "added", key] : ["entities", key]),
          message,
        },
      ],
    });
  }
  if (inside && parent === undefined) {
    throw notAllowed(path, [], `"${id}" needs a parent inside the prefab it is added to`);
  }
  const stored: JsonObject =
    parent === undefined ? {} : { parent: storedParent(draft, path, parent, inside?.prefix ?? "") };
  const at = inside ? [...inside.layer, "added", key] : ["entities", key];
  draft.set(path, at, { ...content, ...stored });
}

function presetType(draft: Draft, id: string): PresetType {
  const preset = draft.registry.preset(id);
  if (!preset)
    throw new CommandError({ code: "UNKNOWN_PRESET", message: `there is no preset "${id}"` });
  return preset;
}

const create = defineCommand(
  "entity.create",
  "Creates an entity from a preset, from the given components, or both.",
  Schema.Struct({
    file,
    entity: Schema.String.annotate({
      description: "New id; slime-a/hat adds an entity to the instance slime-a",
    }),
    parent: Schema.optionalKey(entity),
    domain,
    presentation: Schema.optionalKey(
      Schema.Struct({ components: Schema.Record(Schema.String, fields) }),
    ),
    preset: Schema.optionalKey(
      Schema.String.annotate({
        description: "Preset id, e.g. sprite/sprite; a child of it becomes <entity>-<child>",
      }),
    ),
    components: Schema.optionalKey(
      Schema.Record(Schema.String, fields).annotate({
        description: "Added to those of the preset; their fields win over the preset's",
      }),
    ),
  }),
  (draft, input) => {
    const preset = input.preset === undefined ? undefined : presetType(draft, input.preset);
    const given = input.components ?? {};
    const components: Record<string, FieldValues> = { ...preset?.components };
    for (const [name, values] of Object.entries(given)) {
      components[name] = { ...own(components, name), ...values };
    }
    const create = (
      id: string,
      parent: string | undefined,
      all: Record<string, FieldValues>,
      side?: EntityDomain,
    ) => {
      createEntity(draft, input.file, id, parent, side === "presentation" ? { domain: side } : {});
      for (const [name, values] of Object.entries(all)) {
        addComponent(draft, input.file, id, name, values);
      }
    };
    create(input.entity, input.parent, components, input.domain ?? preset?.domain);
    for (const [name, values] of Object.entries({
      ...preset?.presentation,
      ...input.presentation?.components,
    })) {
      addComponent(draft, input.file, input.entity, name, values, "presentation");
    }
    for (const [child, all] of Object.entries(preset?.children ?? {})) {
      create(`${input.entity}-${child}`, input.entity, all, preset?.childDomains?.[child]);
    }
  },
);

const instantiate = defineCommand(
  "prefab.instantiate",
  "Creates an instance of a prefab, optionally with overrides.",
  Schema.Struct({
    file,
    entity: Schema.String.annotate({ description: "New id of the instance" }),
    prefab: Schema.String.annotate({
      description: "Prefab path without extension, e.g. prefabs/slime",
    }),
    parent: Schema.optionalKey(entity),
    overrides: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.Record(Schema.String, fields)).annotate({
        description:
          "Stable part ID, then component and field. Use presentation.components on a mixed part",
      }),
    ),
  }),
  (draft, input) => {
    draft.document(prefabFile(input.prefab));
    createEntity(draft, input.file, input.entity, input.parent, { prefab: input.prefab });
    for (const [key, components] of Object.entries(input.overrides ?? {})) {
      for (const [name, values] of Object.entries(components)) {
        const id = `${input.entity}/${key}`;
        if (name === "presentation") {
          const map = values.components;
          if (!isObject(map) || Object.keys(values).length !== 1)
            throw notAllowed(
              input.file,
              ["entities", input.entity, "overrides", key, name],
              "expected presentation.components",
            );
          for (const [component, fields] of Object.entries(map)) {
            if (!isObject(fields))
              throw notAllowed(
                input.file,
                ["entities", input.entity, "overrides", key, name, "components", component],
                "expected component fields",
              );
            setFields(draft, input.file, id, component, fields, "presentation");
          }
        } else setFields(draft, input.file, id, name, values);
      }
    }
  },
);

const remove = defineCommand(
  "entity.delete",
  "Deletes an entity or a prefab instance, with everything parented to it.",
  Schema.Struct({ file, entity }),
  (draft, input) => {
    const doc = draft.document(input.file);
    const { entities, instances, root } = draft.resolve(input.file);
    const at = locate(doc, input.entity);
    const top = entities.has(input.entity) ? input.entity : instances.get(input.entity);
    if (!at || top === undefined) throw notFound(input.file, input.entity);
    if (top === root) throw notAllowed(input.file, [], "a prefab cannot lose its root entity");

    const doomed = new Set([top]);
    for (let before = 0; before !== doomed.size;) {
      before = doomed.size;
      for (const e of entities.values()) {
        if (e.parent !== null && doomed.has(e.parent)) doomed.add(e.id);
      }
    }
    const paths: (readonly string[])[] = [];
    eachOwnSource(doc, (id, path) => {
      if (doomed.has(instances.get(id) ?? id)) paths.push(path);
    });

    const inherited = locate(doc, top);
    if (at.kind === "inherited" && inherited?.kind === "inherited") {
      const { layer, key } = inherited;
      const prefix = top.slice(0, top.length - key.length);
      if (instances.get(prefix.slice(0, -1)) === top) {
        throw notAllowed(
          input.file,
          layer,
          `"${top}" is the root of the instance "${prefix.slice(0, -1)}"; delete the instance`,
        );
      }
      // What this layer says about the deleted entities would be orphaned.
      for (const section of ["overrides", "added", "removed"] as const) {
        for (const other of Object.keys(layerOf(getLayer(draft, input.file, layer))[section])) {
          if (doomed.has(prefix + other)) paths.push([...layer, section, other]);
        }
      }
      draft.set(input.file, [...layer, "removed", key], true);
    }
    // Deepest first: an added entity goes before the instance that holds it.
    for (const path of paths.sort((a, b) => b.length - a.length)) {
      if (draft.get(input.file, path) !== undefined) draft.set(input.file, path, undefined);
    }
  },
);

function getLayer(draft: Draft, path: string, layer: readonly string[]): JsonObject {
  return draft.get(path, layer) as JsonObject;
}

function ownSource(draft: Draft, path: string, id: string, verb: string) {
  const at = locate(draft.document(path), id);
  if (at?.kind === "own") return at;
  const { entities, instances } = draft.resolve(path);
  if (!at || (!entities.has(id) && !instances.has(id))) throw notFound(path, id);
  throw notAllowed(path, at.layer, `"${id}" comes from prefab "${at.prefab}"; ${verb} it there`);
}

const rename = defineCommand(
  "entity.rename",
  "Changes the id of an entity and every mention of it, in all documents.",
  Schema.Struct({
    file,
    entity,
    to: Schema.String.annotate({ description: "New id, without the part before the last /" }),
  }),
  (draft, input) => {
    const at = ownSource(draft, input.file, input.entity, "rename");
    if (!isLocalId(input.to)) {
      const message = `"${input.to}" is not a valid id: ${ID_RULE}`;
      throw new CommandError({
        code: "INVALID_INPUT",
        message,
        issues: [{ file: input.file, path: jsonPointer(at.path), message }],
      });
    }
    const prefix = input.entity.slice(0, input.entity.lastIndexOf("/") + 1);
    if (prefix + input.to === input.entity) return;
    assertIdFree(draft, input.file, prefix + input.to);
    const before = draft.diagnoseAll();
    draft.documents = renameEntity(draft, input.file, at.path, input.to);
    // Elsewhere the new id may belong to an entity added to an instance, or to an orphaned override that
    // would now apply. Then some diagnostic appears or goes away; a plain rename changes none.
    const after = draft.diagnoseAll();
    const codes = (list: readonly Diagnostic[] = []) =>
      list
        .map((d) => d.code)
        .sort()
        .join();
    const clashes = [...after.keys()].filter((f) => codes(before.get(f)) !== codes(after.get(f)));
    if (clashes.length > 0) {
      throw new CommandError({
        code: "ID_TAKEN",
        message: `"${input.to}" is already used or mentioned in ${clashes.join(", ")}`,
        issues: clashes.flatMap((f) => [...(before.get(f) ?? []), ...(after.get(f) ?? [])]),
      });
    }
  },
);

const reparent = defineCommand(
  "entity.reparent",
  "Moves an entity under another parent, or to the top level with null.",
  Schema.Struct({
    file,
    entity,
    parent: Schema.NullOr(entity),
    keepGlobal: Schema.optionalKey(
      Schema.Boolean.annotate({
        description: "Keep its place in the world; otherwise its local transform stays as it is",
      }),
    ),
  }),
  (draft, input) => {
    const at = ownSource(draft, input.file, input.entity, "reparent");
    const { instances } = draft.resolve(input.file);
    const resolvedId = (id: string) => instances.get(id) ?? id;
    const transform = input.keepGlobal
      ? localUnder(
          draft.resolve(input.file),
          draft.registry,
          resolvedId(input.entity),
          input.parent === null ? null : resolvedId(input.parent),
          at.path,
        )
      : null;
    const inLayer = at.path.at(-2) === "added";
    if (input.parent === null && inLayer) {
      throw notAllowed(input.file, at.path, "an entity added to a prefab needs a parent");
    }
    const prefix = inLayer ? input.entity.slice(0, input.entity.lastIndexOf("/") + 1) : "";
    const parent =
      input.parent === null ? undefined : storedParent(draft, input.file, input.parent, prefix);
    draft.set(input.file, [...at.path, "parent"], parent);
    checkInheritance(draft.resolve(input.file), resolvedId(input.entity));
    if (transform)
      setFields(draft, input.file, input.entity, transform.component, transform.fields);
  },
);

const set = defineCommand(
  "component.set",
  "Sets fields of a component. On a prefab instance this stores overrides, and drops those equal to the prefab.",
  Schema.Struct({ file, entity, domain, component, fields }),
  (draft, input) =>
    setFields(draft, input.file, input.entity, input.component, input.fields, input.domain),
);

function addComponent(
  draft: Draft,
  path: string,
  id: string,
  name: string,
  values: FieldValues,
  side?: EntityDomain,
): void {
  const type = componentType(draft, name);
  const target = targetEntity(draft, path, id, side);
  const { entity: resolved, at } = target;
  if (own(resolved.components, name)) {
    throw new CommandError({
      code: "COMPONENT_EXISTS",
      message: `"${resolved.id}" in ${path} already has ${name}`,
    });
  }
  if (at.kind === "own") {
    const where = [...at.path, ...target.prefix, name];
    draft.set(path, where, checkFields(draft, path, where, type, values));
    return;
  }
  const removed = [...at.layer, "removed", at.key, ...target.prefix, name];
  if (draft.get(path, removed) === true) {
    // The prefab has it: bring it back, with every field as if it were newly added.
    const all = [...type.fields]
      .filter(([field]) => fieldWriteError(type, field, "source") === null)
      .map(([field, t]) => [field, own(values, field) ?? t.default]);
    draft.set(path, removed, undefined);
    setFields(draft, path, id, name, { ...values, ...Object.fromEntries(all) }, side);
    return;
  }
  const where = [...at.layer, "added", at.key, ...target.prefix, name];
  draft.set(path, where, checkFields(draft, path, where, type, values));
}

const addComponentCommand = defineCommand(
  "component.add",
  "Adds a component; fields that are not given have their defaults.",
  Schema.Struct({ file, entity, domain, component, fields: Schema.optionalKey(fields) }),
  (draft, input) =>
    addComponent(
      draft,
      input.file,
      input.entity,
      input.component,
      input.fields ?? {},
      input.domain,
    ),
);

const removeComponent = defineCommand(
  "component.remove",
  "Removes a component. On a prefab instance the prefab keeps it.",
  Schema.Struct({ file, entity, domain, component }),
  (draft, input) => {
    const target = targetEntity(draft, input.file, input.entity, input.domain);
    const { entity: resolved, at } = target;
    const name = input.component;
    if (!own(resolved.components, name)) {
      const message = `"${resolved.id}" in ${input.file} has no ${name}`;
      throw new CommandError({ code: "COMPONENT_NOT_FOUND", message });
    }
    const ownPath = ownComponentPath(draft, input.file, target, name);
    if (ownPath) draft.set(input.file, ownPath, undefined);
    if (at.kind === "own" || !own(resolved.inherited ?? undefined, name)) return;
    const overrides = [...at.layer, "overrides", at.key, ...target.prefix, name];
    if (draft.get(input.file, overrides)) draft.set(input.file, overrides, undefined);
    draft.set(input.file, [...at.layer, "removed", at.key, ...target.prefix, name], true);
  },
);

const revert = defineCommand(
  "override.revert",
  "Drops what an instance changes about an entity of its prefab: one field, one component, or everything. Also clears orphaned overrides.",
  Schema.Struct({
    file,
    entity,
    domain,
    component: Schema.optionalKey(component),
    field: Schema.optionalKey(Schema.String),
  }),
  (draft, input) => {
    const { instances } = draft.resolve(input.file);
    const id = instances.get(input.entity) ?? input.entity;
    const at = locate(draft.document(input.file), id);
    if (!at) throw notFound(input.file, id);
    if (at.kind === "own") {
      throw notAllowed(input.file, at.path, `"${id}" does not come from a prefab`);
    }
    if (input.field !== undefined && input.component === undefined) {
      throw new CommandError({ code: "INVALID_INPUT", message: `"field" needs a "component"` });
    }
    const prefix = input.domain ? targetEntity(draft, input.file, id, input.domain).prefix : [];
    const rest = [...prefix, input.component, input.field].filter((key) => key !== undefined);
    const sections = input.field === undefined ? ["overrides", "added", "removed"] : ["overrides"];
    const paths = sections
      .map((section) => [...at.layer, section, at.key, ...rest])
      .filter((path) => draft.get(input.file, path) !== undefined);
    if (paths.length === 0) {
      const what = [`"${id}"`, ...rest].join(" ");
      throw new CommandError({
        code: "NOTHING_TO_REVERT",
        message: `${input.file} changes nothing about ${what}`,
      });
    }
    for (const path of paths) draft.set(input.file, path, undefined);
  },
);

const apply = defineCommand(
  "override.apply",
  "Moves overridden fields of an instance into its prefab, so every instance gets them.",
  Schema.Struct({ file, entity, domain, component, field: Schema.optionalKey(Schema.String) }),
  (draft, input) => {
    const target = targetEntity(draft, input.file, input.entity, input.domain);
    const { id, entity: resolved, at } = target;
    if (at.kind === "own") {
      throw notAllowed(input.file, at.path, `"${id}" does not come from a prefab`);
    }
    const path = [...at.layer, "overrides", at.key, ...target.prefix, input.component];
    const overridden = draft.get(input.file, path);
    const type = componentType(draft, input.component);
    const names = isObject(overridden)
      ? Object.keys(overridden).filter(
          (name) => type.fields.has(name) && (input.field === undefined || name === input.field),
        )
      : [];
    if (names.length === 0) {
      const what =
        input.field === undefined ? input.component : `${input.component}.${input.field}`;
      throw new CommandError({
        code: "NOTHING_TO_REVERT",
        message: `"${id}" in ${input.file} does not override ${what}`,
      });
    }
    // Entity ids in the prefab are relative to it, so they can only point inside the instance.
    const prefix = id.slice(0, id.length - at.key.length);
    const values: Record<string, JsonValue> = {};
    for (const name of names) {
      const value = own(resolved.components[input.component], name) as JsonValue;
      const field = type.fields.get(name);
      const inside = (ref: JsonValue): JsonValue => {
        if (typeof ref !== "string") return ref;
        if (ref.startsWith(prefix)) return ref.slice(prefix.length);
        const message = `${input.component}.${name} refers to "${ref}", which is outside the prefab`;
        throw new CommandError({
          code: "NOT_ALLOWED",
          message,
          issues: [{ file: input.file, path: jsonPointer([...path, name]), message }],
        });
      };
      if (field?.kind === "entity") values[name] = inside(value);
      else if (field?.kind === "list" && field.item.kind === "entity" && isObject(value)) {
        values[name] = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, inside(v)]));
      } else values[name] = value;
      draft.set(input.file, [...path, name], undefined);
    }
    setFields(draft, prefabFile(at.prefab), at.key, input.component, values, input.domain);
  },
);

/** `value` with the name `from` of the list replaced by `to`; the same object if it has none. */
function renameIn(
  type: FieldType,
  value: JsonValue,
  list: string,
  from: string,
  to: string,
): JsonValue {
  if (type.kind === "list") {
    if (!isObject(value)) return value;
    const items = Object.entries(value).map(([id, item]) => [
      id,
      renameIn(type.item, item, list, from, to),
    ]);
    return items.some(([id, item]) => item !== value[id as string])
      ? Object.fromEntries(items)
      : value;
  }
  if (type.kind === "enum" && type.names === list) return value === from ? to : value;
  if (type.kind !== "flags" || type.names !== list || typeof value !== "string") return value;
  const names = value.split(" ");
  return names.includes(from) ? names.map((n) => (n === from ? to : n)).join(" ") : value;
}

const renameName = defineCommand(
  "names.rename",
  "Replaces a name of one of the project's lists, e.g. a layer, in every document. Rename it in the code first.",
  Schema.Struct({
    names: Schema.String.annotate({ description: "The list, e.g. layer" }),
    from: Schema.String,
    to: Schema.String.annotate({ description: "A name the list has now" }),
  }),
  (draft, input) => {
    let known: readonly string[];
    try {
      known = draft.registry.names(input.names);
    } catch {
      throw new CommandError({
        code: "INVALID_INPUT",
        message: `the project has no names "${input.names}"`,
      });
    }
    if (!known.includes(input.to)) {
      throw new CommandError({
        code: "INVALID_INPUT",
        message: `there is no ${input.names} "${input.to}"; add it in the code first`,
      });
    }
    for (const [file, doc] of draft.documents) {
      eachComponentIn(doc, (name, fields, path) => {
        const type = draft.registry.get(name);
        let next: Record<string, JsonValue> | null = null;
        for (const [field, value] of Object.entries(fields)) {
          const fieldType = type?.fields.get(field);
          const renamed = fieldType
            ? renameIn(fieldType, value, input.names, input.from, input.to)
            : value;
          if (renamed !== value) (next ??= { ...fields })[field] = renamed;
        }
        if (next) draft.set(file, path, next);
      });
    }
    for (const [file, data] of draft.data) {
      const kind = draft.kindOf(file);
      if (kind?.renameName) {
        draft.replaceData(file, kind.renameName(data, input.names, input.from, input.to));
      }
    }
  },
);

const writeDocument = defineCommand(
  "document.write",
  "Creates, replaces or (with null) deletes a whole document, e.g. after its file changed on disk. One that is imported or that another document names cannot be deleted.",
  Schema.Struct({ file, document: Schema.Json }),
  (draft, input) => {
    if (draft.kindOf(input.file)) {
      // The session checks it with the kind.
      const data = input.document === null ? undefined : (input.document as DataRoot);
      draft.replaceData(input.file, data);
      return;
    }
    const next =
      input.document === null
        ? undefined
        : decodeDocument(input.document, input.file, draft.registry);
    draft.replace(input.file, next);
  },
);

export { expectedValueSchema };

const setDataValue = defineCommand(
  "data.set",
  "Sets one value of a data file such as a tile set, or removes it when `value` is left out. Pass `expected` for conditional writes.",
  Schema.Struct({
    file: Schema.String.annotate({ description: "Data file, e.g. effects/sparks.particle.json" }),
    path: Schema.Array(Schema.String).check(Schema.isMinLength(1)).annotate({
      description:
        "Keys from the top; the index for a list item. To add or remove items, set the list",
    }),
    value: Schema.optionalKey(Schema.Json),
    expected: Schema.optionalKey(expectedValueSchema),
  }),
  (draft, input) => {
    if (input.expected !== undefined) {
      const current = getData(draft.dataFile(input.file), input.path);
      if (!expectedValueMatches(current, input.expected)) {
        throw new CommandError({
          code: "CONFLICT",
          message: `${input.file} at ${jsonPointer(input.path)} changed since it was read`,
          issues: [
            {
              file: input.file,
              path: jsonPointer(input.path),
              message: "value changed since it was read",
            },
          ],
          actual: expectedValueOf(current),
        });
      }
    }
    draft.setData(input.file, input.path, input.value);
  },
);

export const basicCommands = [
  create,
  instantiate,
  remove,
  rename,
  reparent,
  set,
  addComponentCommand,
  removeComponent,
  revert,
  apply,
  writeDocument,
  setDataValue,
  renameName,
];
