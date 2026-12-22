import type { ContentSources } from "./contentCatalog";
import type { Command } from "@takten/commands";
import {
  fieldWriteError,
  type ComponentRegistry,
  type ComponentType,
  type FieldType,
} from "@takten/scene";
import { JsonPointer, SchemaRepresentation, type JsonSchema, type SchemaAST } from "effect";

/** A command, for whoever does not have its code. */
export interface CommandInfo {
  readonly name: string;
  readonly description: string;
  /** JSON Schema of what it takes, referencing `SessionCatalog.definitions` for `$defs`. */
  readonly input: Readonly<Record<string, unknown>>;
}

/**
 * What the session's reading of the project's code allows. Every client is told when it connects, and again after a
 * restart: agents have no other way to know, and what is on disk may be code that the session has not taken yet.
 */
export interface SessionCatalog {
  readonly sources?: ContentSources;
  /** The built-in commands and the project's. */
  readonly commands: readonly CommandInfo[];
  /** Shared JSON Schema `$defs` referenced by `commands`. */
  readonly definitions: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** The type and default of each field, by component. */
  readonly components: Readonly<Record<string, Readonly<Record<string, object>>>>;
  readonly presets: readonly string[];
}

function describeType(type: FieldType): object {
  if (type.kind === "list") return { ...type, item: describeType(type.item) };
  if (type.kind === "enum" || type.kind === "flags") {
    return { ...type, values: Object.keys(type.values) };
  }
  return type;
}

/** Retain read-only fields and give clients the same denial reason as the corresponding write. */
function describeField(component: ComponentType, field: string, type: FieldType): object {
  const { enumTitles, ...label } = component.labels.get(field)!;
  const permissions: Record<string, boolean> = {};
  const denied: Record<string, string> = {};
  for (const operation of ["source", "initial", "step", "promotion"] as const) {
    const reason = fieldWriteError(component, field, operation);
    permissions[operation] = reason === null;
    if (reason) denied[operation] = reason;
  }
  return {
    ...describeType(type),
    ...label,
    enumTitles: Object.fromEntries(enumTitles),
    permissions,
    denied,
  };
}

/** Effect already emits `{}` for opaque declarations; add a note only when the leaf is not JSON itself. */
function noteOpaque(rep: SchemaRepresentation.Representation): SchemaRepresentation.Representation {
  switch (rep._tag) {
    case "Declaration": {
      const id = rep.representation?.id;
      if (id === "effect/schema/Json" || id === "effect/schema/MutableJson") return rep;
      const expected =
        typeof rep.annotations?.expected === "string"
          ? rep.annotations.expected
          : typeof rep.annotations?.identifier === "string"
            ? rep.annotations.identifier
            : "Declaration";
      const note = `Cannot be written as JSON Schema (${expected} cannot be represented in JSON Schema); validated by the session when the edit runs.`;
      const existing = rep.annotations?.description;
      const description =
        typeof existing === "string" && existing.length > 0 ? `${existing} ${note}` : note;
      return { ...rep, annotations: { ...rep.annotations, description } };
    }
    case "Suspend":
      return { ...rep, thunk: noteOpaque(rep.thunk) };
    case "Arrays":
      return {
        ...rep,
        elements: rep.elements.map((el) => ({ ...el, type: noteOpaque(el.type) })),
        rest: rep.rest.map(noteOpaque),
      };
    case "Objects":
      return {
        ...rep,
        propertySignatures: rep.propertySignatures.map((p) => ({ ...p, type: noteOpaque(p.type) })),
        indexSignatures: rep.indexSignatures.map((i) => ({ ...i, type: noteOpaque(i.type) })),
      };
    case "Union":
      return { ...rep, types: rep.types.map(noteOpaque) };
    case "String":
      return rep.content?.schema
        ? { ...rep, content: { ...rep.content, schema: noteOpaque(rep.content.schema) } }
        : rep;
    default:
      return rep;
  }
}

function setOwn<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function noteOpaqueReferences(
  references: SchemaRepresentation.References,
): SchemaRepresentation.References {
  const out: Record<string, SchemaRepresentation.Representation> = {};
  for (const [key, rep] of Object.entries(references)) setOwn(out, key, noteOpaque(rep));
  return out;
}

type SchemaObject = Readonly<Record<string, unknown>>;

const SUBSCHEMA_KEYS = new Set([
  "additionalProperties",
  "contains",
  "contentSchema",
  "else",
  "if",
  "items",
  "not",
  "propertyNames",
  "then",
  "unevaluatedItems",
  "unevaluatedProperties",
]);
const SUBSCHEMA_ARRAY_KEYS = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const SUBSCHEMA_MAP_KEYS = new Set([
  "$defs",
  "definitions",
  "dependentSchemas",
  "patternProperties",
  "properties",
]);

const isSchemaObject = (value: unknown): value is SchemaObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasResourceId = (schema: SchemaObject): boolean =>
  typeof schema.$id === "string" && schema.$id.length > 0;

function collectSchemaRefs(schema: unknown, out: string[]): void {
  if (!isSchemaObject(schema) || hasResourceId(schema)) return;
  if (typeof schema.$ref === "string") out.push(schema.$ref);
  for (const [key, value] of Object.entries(schema)) {
    if (SUBSCHEMA_KEYS.has(key)) {
      collectSchemaRefs(value, out);
    } else if (SUBSCHEMA_ARRAY_KEYS.has(key) && Array.isArray(value)) {
      for (const item of value) collectSchemaRefs(item, out);
    } else if (SUBSCHEMA_MAP_KEYS.has(key) && isSchemaObject(value)) {
      for (const entry of Object.values(value)) collectSchemaRefs(entry, out);
    }
  }
}

type ClassifiedRef =
  | { readonly kind: "commandRoot"; readonly tokens: readonly string[] }
  | { readonly kind: "sharedDef"; readonly key: string; readonly rest: readonly string[] }
  | { readonly kind: "other" };

function classifyRef(
  ref: string,
  sharedDefs: Readonly<Record<string, SchemaObject>>,
  rootLocalDefs?: SchemaObject,
): ClassifiedRef {
  if (!ref.startsWith("#")) return { kind: "other" };
  const tokens = JsonPointer.parseUriFragment(ref);
  if (tokens === undefined) return { kind: "other" };
  if (tokens.length === 0) return { kind: "commandRoot", tokens };
  if (tokens[0] === "$defs" && tokens.length >= 2) {
    const defKey = tokens[1]!;
    if (rootLocalDefs && Object.hasOwn(rootLocalDefs, defKey)) {
      return { kind: "commandRoot", tokens };
    }
    if (Object.hasOwn(sharedDefs, defKey)) {
      return { kind: "sharedDef", key: defKey, rest: tokens.slice(2) };
    }
  }
  return { kind: "commandRoot", tokens };
}

function directSharedDefKey(
  schema: SchemaObject,
  sharedDefs: Readonly<Record<string, SchemaObject>>,
): string | undefined {
  const keys = Object.keys(schema);
  if (keys.length !== 1 || keys[0] !== "$ref" || typeof schema.$ref !== "string") {
    return undefined;
  }
  const tokens = JsonPointer.parseUriFragment(schema.$ref);
  if (tokens?.length === 2 && tokens[0] === "$defs" && Object.hasOwn(sharedDefs, tokens[1]!)) {
    return tokens[1]!;
  }
  return undefined;
}

function uniqueDefKey(base: string, defs: Readonly<Record<string, unknown>>): string {
  if (!Object.hasOwn(defs, base)) return base;
  let index = 2;
  while (Object.hasOwn(defs, `${base}_${index}`)) index++;
  return `${base}_${index}`;
}

interface MovedPath {
  readonly prefix: readonly string[];
  readonly target: readonly string[];
}

function collectHoistedResources(
  schema: unknown,
  path: readonly string[],
  nextDefs: Record<string, SchemaObject>,
  hoistedResources: Map<string, string>,
  movedPaths: MovedPath[],
): void {
  if (!isSchemaObject(schema)) return;
  if (path.length > 0 && hasResourceId(schema)) {
    const id = schema.$id as string;
    let resourceKey = hoistedResources.get(id);
    if (resourceKey === undefined) {
      resourceKey = uniqueDefKey("resource", nextDefs);
      setOwn(nextDefs, resourceKey, schema);
      hoistedResources.set(id, resourceKey);
    }
    movedPaths.push({ prefix: path, target: ["$defs", resourceKey] });
    return;
  }
  for (const [key, value] of Object.entries(schema)) {
    if (SUBSCHEMA_KEYS.has(key)) {
      collectHoistedResources(value, [...path, key], nextDefs, hoistedResources, movedPaths);
    } else if (SUBSCHEMA_ARRAY_KEYS.has(key) && Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        collectHoistedResources(
          value[i],
          [...path, key, String(i)],
          nextDefs,
          hoistedResources,
          movedPaths,
        );
      }
    } else if (SUBSCHEMA_MAP_KEYS.has(key) && isSchemaObject(value)) {
      for (const [entryKey, entryVal] of Object.entries(value)) {
        collectHoistedResources(
          entryVal,
          [...path, key, entryKey],
          nextDefs,
          hoistedResources,
          movedPaths,
        );
      }
    }
  }
}

function redirectTokens(
  tokens: readonly string[],
  basePath: readonly string[],
  movedPaths: readonly MovedPath[] | undefined,
): readonly string[] {
  if (movedPaths) {
    for (const { prefix, target } of movedPaths) {
      if (
        tokens.length >= prefix.length &&
        prefix.every((segment, index) => tokens[index] === segment)
      ) {
        return [...target, ...tokens.slice(prefix.length)];
      }
    }
  }
  return [...basePath, ...tokens];
}

function rewriteScopedRefs(
  schema: SchemaObject,
  rootPath: readonly string[],
  effectiveRootPath: readonly string[],
  clonedMap: ReadonlyMap<string, string>,
  sharedDefs: Readonly<Record<string, SchemaObject>>,
  hoistedResources: ReadonlyMap<string, string>,
  rootMovedPaths: readonly MovedPath[],
  defMovedPaths: ReadonlyMap<string, readonly MovedPath[]>,
  rootLocalDefs?: SchemaObject,
): SchemaObject {
  if (hasResourceId(schema)) {
    const resourceKey = hoistedResources.get(schema.$id as string);
    return resourceKey !== undefined
      ? { $ref: JsonPointer.formatUriFragment(["$defs", resourceKey]) }
      : schema;
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "$ref" && typeof value === "string") {
      const classified = classifyRef(value, sharedDefs, rootLocalDefs);
      if (classified.kind === "commandRoot") {
        const targetTokens =
          classified.tokens.length === 0
            ? rootPath
            : redirectTokens(classified.tokens, effectiveRootPath, rootMovedPaths);
        setOwn(out, key, JsonPointer.formatUriFragment(targetTokens));
      } else if (classified.kind === "sharedDef") {
        const clonedKey = clonedMap.get(classified.key);
        if (clonedKey !== undefined) {
          const targetTokens =
            classified.rest.length === 0
              ? ["$defs", clonedKey]
              : redirectTokens(
                  classified.rest,
                  ["$defs", clonedKey],
                  defMovedPaths.get(classified.key),
                );
          setOwn(out, key, JsonPointer.formatUriFragment(targetTokens));
        } else {
          setOwn(out, key, value);
        }
      } else {
        setOwn(out, key, value);
      }
    } else if (SUBSCHEMA_KEYS.has(key) && isSchemaObject(value)) {
      setOwn(
        out,
        key,
        rewriteScopedRefs(
          value,
          rootPath,
          effectiveRootPath,
          clonedMap,
          sharedDefs,
          hoistedResources,
          rootMovedPaths,
          defMovedPaths,
          rootLocalDefs,
        ),
      );
    } else if (SUBSCHEMA_ARRAY_KEYS.has(key) && Array.isArray(value)) {
      setOwn(
        out,
        key,
        value.map((item) =>
          isSchemaObject(item)
            ? rewriteScopedRefs(
                item,
                rootPath,
                effectiveRootPath,
                clonedMap,
                sharedDefs,
                hoistedResources,
                rootMovedPaths,
                defMovedPaths,
                rootLocalDefs,
              )
            : item,
        ),
      );
    } else if (SUBSCHEMA_MAP_KEYS.has(key) && isSchemaObject(value)) {
      const mapped: Record<string, unknown> = {};
      for (const [entryKey, entryVal] of Object.entries(value)) {
        setOwn(
          mapped,
          entryKey,
          isSchemaObject(entryVal)
            ? rewriteScopedRefs(
                entryVal,
                rootPath,
                effectiveRootPath,
                clonedMap,
                sharedDefs,
                hoistedResources,
                rootMovedPaths,
                defMovedPaths,
                rootLocalDefs,
              )
            : entryVal,
        );
      }
      setOwn(out, key, mapped);
    } else {
      setOwn(out, key, value);
    }
  }
  return out;
}

/**
 * Keeps each command's root-relative JSON Pointer `$ref` (`#`, `#/...`, or local `$defs`) scoped to that command
 * when all commands are embedded inside the merged MCP `edit` document, while hoisting nested `$id` resources
 * once into shared `$defs` (redirecting any subpath pointers into them) and applying URI fragment percent-encoding.
 */
function scopeCommandSchemas(
  commands: readonly Command[],
  schemas: readonly JsonSchema.JsonSchema[],
  definitions: JsonSchema.Definitions,
): {
  readonly schemas: readonly JsonSchema.JsonSchema[];
  readonly definitions: JsonSchema.Definitions;
} {
  const baseDefs = definitions as Readonly<Record<string, SchemaObject>>;
  const nextDefs: Record<string, SchemaObject> = {};
  for (const [key, value] of Object.entries(baseDefs)) setOwn(nextDefs, key, value);
  const nextSchemas: JsonSchema.JsonSchema[] = [...schemas];
  const replacedOriginals = new Set<string>();
  const hoistedResources = new Map<string, string>();

  for (let i = 0; i < commands.length; i++) {
    const schema = schemas[i] as SchemaObject;
    const directKey = directSharedDefKey(schema, baseDefs);
    const rootNode = directKey !== undefined ? baseDefs[directKey]! : schema;
    if (hasResourceId(rootNode)) continue;

    // Follow bare single-key `$ref` wrappers (e.g. `Schema.suspend` indirections) to locate the effective root object.
    let effectiveRootKey = directKey;
    let effectiveRootNode = rootNode;
    const seenRoots = new Set<string>(directKey !== undefined ? [directKey] : []);
    for (;;) {
      const nextKey = directSharedDefKey(effectiveRootNode, baseDefs);
      if (nextKey === undefined || seenRoots.has(nextKey)) break;
      seenRoots.add(nextKey);
      effectiveRootKey = nextKey;
      effectiveRootNode = baseDefs[nextKey]!;
    }

    const rootLocalDefs = isSchemaObject(effectiveRootNode.$defs)
      ? effectiveRootNode.$defs
      : undefined;
    const rootRefs: string[] = [];
    collectSchemaRefs(rootNode, rootRefs);

    let rootHasCommandRef = false;
    const reachableDefs = new Map<string, { hasCommandRef: boolean; edges: Set<string> }>();
    const queue: string[] = [];
    const enqueueShared = (key: string) => {
      if (reachableDefs.has(key) || !Object.hasOwn(baseDefs, key)) return;
      reachableDefs.set(key, { hasCommandRef: false, edges: new Set() });
      queue.push(key);
    };

    for (const ref of rootRefs) {
      const classified = classifyRef(ref, baseDefs, rootLocalDefs);
      if (classified.kind === "commandRoot") rootHasCommandRef = true;
      else if (classified.kind === "sharedDef") enqueueShared(classified.key);
    }

    for (let cursor = 0; cursor < queue.length; cursor++) {
      const defKey = queue[cursor]!;
      const info = reachableDefs.get(defKey)!;
      const refs: string[] = [];
      collectSchemaRefs(baseDefs[defKey], refs);
      for (const ref of refs) {
        const classified = classifyRef(ref, baseDefs, rootLocalDefs);
        if (classified.kind === "commandRoot") {
          info.hasCommandRef = true;
        } else if (classified.kind === "sharedDef") {
          info.edges.add(classified.key);
          enqueueShared(classified.key);
        }
      }
    }

    const needsClone = new Set<string>();
    for (const [defKey, info] of reachableDefs) {
      if (info.hasCommandRef) needsClone.add(defKey);
    }
    let grew = true;
    while (grew) {
      grew = false;
      for (const [defKey, info] of reachableDefs) {
        if (needsClone.has(defKey)) continue;
        for (const dep of info.edges) {
          if (needsClone.has(dep)) {
            needsClone.add(defKey);
            grew = true;
            break;
          }
        }
      }
    }

    if (!rootHasCommandRef && needsClone.size === 0) continue;

    const cmdName = commands[i]!.name;
    const rootKey = uniqueDefKey(`command:${cmdName}`, nextDefs);
    const rootPath = ["$defs", rootKey] as const;
    const clonedMap = new Map<string, string>();
    if (directKey !== undefined) {
      clonedMap.set(directKey, rootKey);
      replacedOriginals.add(directKey);
    }
    for (const origKey of needsClone) {
      if (origKey === directKey) continue;
      const clonedKey = uniqueDefKey(`command:${cmdName}:${origKey}`, nextDefs);
      clonedMap.set(origKey, clonedKey);
      replacedOriginals.add(origKey);
    }

    // Pass 1: hoist every nested `$id` resource inside cloned nodes and record original subpaths.
    const defMovedPaths = new Map<string, MovedPath[]>();
    const collectFor = (node: SchemaObject): MovedPath[] => {
      const moved: MovedPath[] = [];
      collectHoistedResources(node, [], nextDefs, hoistedResources, moved);
      moved.sort((a, b) => b.prefix.length - a.prefix.length);
      return moved;
    };
    const rootOwnMoved = collectFor(rootNode);
    if (directKey !== undefined) defMovedPaths.set(directKey, rootOwnMoved);
    for (const origKey of clonedMap.keys()) {
      if (origKey === directKey) continue;
      defMovedPaths.set(origKey, collectFor(baseDefs[origKey]!));
    }

    const effectiveClonedKey =
      effectiveRootKey !== undefined ? clonedMap.get(effectiveRootKey) : undefined;
    const effectiveRootPath =
      effectiveClonedKey !== undefined ? (["$defs", effectiveClonedKey] as const) : rootPath;
    const rootMovedPaths =
      effectiveRootKey !== undefined
        ? (defMovedPaths.get(effectiveRootKey) ?? rootOwnMoved)
        : rootOwnMoved;

    // Pass 2: rewrite all command-root and cloned-definition `$ref`s, redirecting subpaths of hoisted `$id` resources.
    setOwn(
      nextDefs,
      rootKey,
      rewriteScopedRefs(
        rootNode,
        rootPath,
        effectiveRootPath,
        clonedMap,
        baseDefs,
        hoistedResources,
        rootMovedPaths,
        defMovedPaths,
        rootLocalDefs,
      ),
    );
    for (const [origKey, clonedKey] of clonedMap) {
      if (origKey === directKey) continue;
      setOwn(
        nextDefs,
        clonedKey,
        rewriteScopedRefs(
          baseDefs[origKey]!,
          rootPath,
          effectiveRootPath,
          clonedMap,
          baseDefs,
          hoistedResources,
          rootMovedPaths,
          defMovedPaths,
          rootLocalDefs,
        ),
      );
    }
    nextSchemas[i] = { $ref: JsonPointer.formatUriFragment(rootPath) };
  }

  if (replacedOriginals.size > 0) {
    const referenced = new Set<string>();
    const scanQueue: SchemaObject[] = nextSchemas as SchemaObject[];
    const visitedDefs = new Set<string>();
    const scan = (node: SchemaObject) => {
      const refs: string[] = [];
      collectSchemaRefs(node, refs);
      for (const ref of refs) {
        const tokens = JsonPointer.parseUriFragment(ref);
        if (tokens && tokens.length >= 2 && tokens[0] === "$defs") {
          const defKey = tokens[1]!;
          if (Object.hasOwn(nextDefs, defKey)) {
            referenced.add(defKey);
            if (!visitedDefs.has(defKey)) {
              visitedDefs.add(defKey);
              scan(nextDefs[defKey]!);
            }
          }
        }
      }
    };
    for (const schema of scanQueue) scan(schema);
    for (const origKey of replacedOriginals) {
      if (!referenced.has(origKey)) delete nextDefs[origKey];
    }
  }

  return {
    schemas: nextSchemas,
    definitions: nextDefs as JsonSchema.Definitions,
  };
}

export function describeCatalog(
  registry: ComponentRegistry,
  commands: Iterable<Command>,
): SessionCatalog {
  const list = [...commands];
  let schemas: readonly JsonSchema.JsonSchema[] = [];
  let definitions: JsonSchema.Definitions = {};
  if (list.length > 0) {
    const [first, ...rest] = list.map((c) => c.input.ast) as [SchemaAST.AST, ...SchemaAST.AST[]];
    try {
      const multiRep = SchemaRepresentation.toRepresentations([first, ...rest]);
      const [firstRep, ...restReps] = multiRep.representations.map(noteOpaque) as [
        SchemaRepresentation.Representation,
        ...SchemaRepresentation.Representation[],
      ];
      const multiDoc = SchemaRepresentation.toJsonSchemaMultiDocument(
        {
          representations: [firstRep, ...restReps],
          references: noteOpaqueReferences(multiRep.references),
        },
        { onExcessProperty: "error" },
      );
      const scoped = scopeCommandSchemas(list, multiDoc.schemas, multiDoc.definitions);
      schemas = scoped.schemas;
      definitions = scoped.definitions;
    } catch (multiCause) {
      for (const { name, input } of list) {
        try {
          const doc = SchemaRepresentation.toRepresentation(input.ast);
          SchemaRepresentation.toJsonSchemaDocument(
            {
              representation: noteOpaque(doc.representation),
              references: noteOpaqueReferences(doc.references),
            },
            { onExcessProperty: "error" },
          );
        } catch (cause) {
          const reason = cause instanceof Error ? cause.message : String(cause);
          throw new Error(`[session] cannot describe command "${name}": ${reason}`, { cause });
        }
      }
      const reason = multiCause instanceof Error ? multiCause.message : String(multiCause);
      throw new Error(`[session] cannot describe commands: ${reason}`, { cause: multiCause });
    }
  }

  return {
    commands: list.map((command, index) => ({
      name: command.name,
      description: command.description,
      input: schemas[index] as Readonly<Record<string, unknown>>,
    })),
    definitions,
    components: Object.fromEntries(
      registry
        .list()
        .map((component) => [
          component.name,
          Object.fromEntries(
            [...component.fields].map(([field, type]) => [
              field,
              describeField(component, field, type),
            ]),
          ),
        ]),
    ),
    presets: registry.presets().map((preset) => preset.id),
  };
}
