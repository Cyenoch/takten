import { lstatSync, realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { Effect, FileSystem, JsonPointer, JsonSchema, Option, Path, Result, Schema } from "effect";

import { loadProjectPluginSpecs, ProjectPluginError } from "../effectProject";
import { compareCodeUnit, isPlainRecord } from "../pathPolicy";
import { loadProject, projectConfigSchema, type Project } from "../project";
import { writeFileAtomic, writeIfChanged, type WriteOutcome } from "../writeFile";

export type SchemaSynthesisErrorReason =
  "invalid-plugin-schema" | "conflicting-plugin" | "plugin-load-failed" | "write-failed";

/** Raised when `takten.schema.json` synthesis encounters an invalid or conflicting plugin schema. */
export class SchemaSynthesisError extends Schema.TaggedError<SchemaSynthesisError>()(
  "SchemaSynthesisError",
  {
    reason: Schema.Literals([
      "invalid-plugin-schema",
      "conflicting-plugin",
      "plugin-load-failed",
      "write-failed",
    ]),
    plugin: Schema.String,
    use: Schema.optionalKey(Schema.String),
    path: Schema.optionalKey(Schema.String),
    message: Schema.String,
  },
) {}

export interface PluginSchemaContribution {
  /** Specifier written in `takten.json` `plugins[].use` (e.g. `"@takten/build/navigation"` or `"./plugins/game.ts"`). */
  readonly use: string;
  /** Optional plugin identifier (`plugin.name`). */
  readonly name?: string;
  /** Effect Schema declared on `plugin.Config`. */
  readonly Config: Schema.Decoder<unknown, never> | undefined;
}

export interface SynthesizeTaktenSchemaOptions {
  /** Override the core `takten.json` Effect Schema (defaults to `projectConfigSchema`). */
  readonly coreSchema?: Schema.Top;
  /** Optional `$id` URI for the generated JSON Schema document. */
  readonly id?: string;
}

export interface SynthesizedTaktenSchema {
  readonly schema: Readonly<Record<string, unknown>>;
  readonly text: string;
}

export interface WriteTaktenSchemaResult extends SynthesizedTaktenSchema {
  readonly file: string;
  readonly changed: boolean;
  readonly outcome: WriteOutcome;
}

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJson);
  }
  if (!isPlainRecord(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort(compareCodeUnit)) {
    out[key] = canonicalizeJson(value[key]);
  }
  return out;
}

function parseDefsRef(ref: unknown): string | undefined {
  if (typeof ref !== "string" || !ref.startsWith("#/")) {
    return undefined;
  }
  const tokens = JsonPointer.parseUriFragment(ref);
  if (tokens === undefined || tokens.length !== 2 || tokens[0] !== "$defs") {
    return undefined;
  }
  return tokens[1];
}

function resolveRefSchema(
  node: JsonSchema.JsonSchema,
  definitions: JsonSchema.Definitions,
  seen: Set<string> = new Set(),
): JsonSchema.JsonSchema {
  const defKey = parseDefsRef(node["$ref"]);
  if (defKey === undefined) {
    return node;
  }
  if (seen.has(defKey)) return node;
  const target = definitions[defKey];
  if (!target) return node;
  seen.add(defKey);
  return resolveRefSchema(target, definitions, seen);
}

function isObjectCompatibleJsonSchema(
  node: JsonSchema.JsonSchema,
  definitions: JsonSchema.Definitions,
  seen: Set<JsonSchema.JsonSchema> = new Set(),
): boolean {
  const resolved = resolveRefSchema(node, definitions);
  if (seen.has(resolved)) return true;
  seen.add(resolved);

  const type = resolved["type"];
  if (type === "object") return true;
  if (typeof type === "string") return false;
  if (Array.isArray(type)) {
    return type.length > 0 && type.every((t) => t === "object");
  }

  for (const branchKey of ["anyOf", "oneOf", "allOf"] as const) {
    const branches = resolved[branchKey];
    if (Array.isArray(branches) && branches.length > 0) {
      return branches.every(
        (branch) =>
          isPlainRecord(branch) &&
          isObjectCompatibleJsonSchema(branch as JsonSchema.JsonSchema, definitions, seen),
      );
    }
  }

  if (Object.hasOwn(resolved, "const") || Array.isArray(resolved["enum"])) {
    const sample = Object.hasOwn(resolved, "const")
      ? [resolved["const"]]
      : (resolved["enum"] as unknown[]);
    return sample.every((v) => isPlainRecord(v));
  }

  // Reject impossible schemas such as Schema.Never (`{ not: {} }`) or `{ not: true }`.
  if (
    Object.hasOwn(resolved, "not") &&
    (resolved["not"] === true ||
      (isPlainRecord(resolved["not"]) && Object.keys(resolved["not"]).length === 0))
  ) {
    return false;
  }

  if (
    isPlainRecord(resolved["properties"]) ||
    isPlainRecord(resolved["patternProperties"]) ||
    Object.hasOwn(resolved, "additionalProperties")
  ) {
    return !Object.hasOwn(resolved, "items") && !Object.hasOwn(resolved, "pattern");
  }

  // An unconstrained empty schema (e.g. `Schema.Unknown`) can accept objects.
  return (
    !Object.hasOwn(resolved, "items") &&
    !Object.hasOwn(resolved, "pattern") &&
    !Object.hasOwn(resolved, "not")
  );
}

function sanitizeDefPrefix(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_.-]/g, "_").replace(/^_+|_+$/g, "");
  return cleaned.length > 0 ? cleaned : "plugin";
}

function rewriteJsonRefs(value: unknown, rewrite: (ref: string) => string): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => rewriteJsonRefs(item, rewrite));
  }
  if (!isPlainRecord(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    if (key === "$ref" && typeof val === "string") {
      out[key] = rewrite(val);
    } else {
      out[key] = rewriteJsonRefs(val, rewrite);
    }
  }
  return out;
}

function rewritePluginDocRefs(
  doc: JsonSchema.Document<"draft-2020-12">,
  prefix: string,
  targetDefs: Record<string, JsonSchema.JsonSchema>,
): JsonSchema.JsonSchema {
  const keyMap = new Map<string, string>();
  for (const key of Object.keys(doc.definitions).sort(compareCodeUnit)) {
    keyMap.set(key, `${prefix}.${key}`);
  }

  const rewrite = (ref: string): string => {
    const rawKey = parseDefsRef(ref);
    if (rawKey === undefined) return ref;
    const mapped = keyMap.get(rawKey);
    return mapped !== undefined ? JsonPointer.formatUriFragment(["$defs", mapped]) : ref;
  };

  for (const [oldKey, newKey] of keyMap) {
    targetDefs[newKey] = rewriteJsonRefs(
      doc.definitions[oldKey]!,
      rewrite,
    ) as JsonSchema.JsonSchema;
  }
  return rewriteJsonRefs(doc.schema, rewrite) as JsonSchema.JsonSchema;
}

/**
 * Dynamically synthesizes a deterministic Draft 2020-12 JSON Schema for `takten.json`
 * by combining the core `projectConfigSchema` with every enabled plugin's Effect `Config` Schema.
 */
export const synthesizeTaktenSchema = Effect.fn("Lint.synthesizeTaktenSchema")(function* (
  contributions: readonly PluginSchemaContribution[],
  options?: SynthesizeTaktenSchemaOptions,
): Effect.fn.Return<SynthesizedTaktenSchema, SchemaSynthesisError> {
  const coreSchema = options?.coreSchema ?? projectConfigSchema;
  const coreDoc = yield* Effect.try({
    try: () =>
      Schema.toJsonSchemaDocument(coreSchema, {
        onExcessProperty: "error",
      }),
    catch: (cause) =>
      new SchemaSynthesisError({
        reason: "invalid-plugin-schema",
        plugin: "core",
        message: `[schema] failed to compile core takten.json schema: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });

  const sortedContributions = [...contributions].sort(
    (a, b) => compareCodeUnit(a.use, b.use) || compareCodeUnit(a.name ?? "", b.name ?? ""),
  );

  const seenUses = new Set<string>();
  const seenNames = new Map<string, string>();
  const usedPrefixes = new Set<string>();
  const mergedDefs: Record<string, JsonSchema.JsonSchema> = { ...coreDoc.definitions };
  const pluginVariants: Record<string, unknown>[] = [];

  for (let i = 0; i < sortedContributions.length; i++) {
    const item = sortedContributions[i]!;
    const use = item.use.trim();
    const pluginName =
      (item.name && item.name.trim().length > 0 ? item.name.trim() : use) || "<unknown>";

    if (use.length === 0) {
      return yield* new SchemaSynthesisError({
        reason: "invalid-plugin-schema",
        plugin: pluginName,
        use: item.use,
        path: `plugins/${i}/use`,
        message: `[schema] plugin "${pluginName}" has an empty "use" specifier`,
      });
    }

    if (seenUses.has(use)) {
      return yield* new SchemaSynthesisError({
        reason: "conflicting-plugin",
        plugin: pluginName,
        use,
        path: "plugins",
        message: `[schema] duplicate enabled plugin specifier "${use}" in takten.json`,
      });
    }
    seenUses.add(use);

    let configJsonSchema: Record<string, unknown>;
    let configRequired = false;

    if (item.Config === undefined) {
      configJsonSchema = {
        type: "object",
        additionalProperties: false,
        description: `Plugin "${pluginName}" takes no config`,
      };
    } else {
      if (!Schema.isSchema(item.Config)) {
        return yield* new SchemaSynthesisError({
          reason: "invalid-plugin-schema",
          plugin: pluginName,
          use,
          path: "plugins",
          message: `[schema] plugin "${pluginName}" (${use}) exported an invalid Config: expected an Effect Schema`,
        });
      }

      const compiledPluginDoc = yield* Effect.try({
        try: () =>
          Schema.toJsonSchemaDocument(item.Config as Schema.Top, {
            onExcessProperty: "error",
          }),
        catch: (cause) =>
          new SchemaSynthesisError({
            reason: "invalid-plugin-schema",
            plugin: pluginName,
            use,
            path: "plugins",
            message: `[schema] plugin "${pluginName}" (${use}) Config could not be converted to JSON Schema: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      });

      if (!isObjectCompatibleJsonSchema(compiledPluginDoc.schema, compiledPluginDoc.definitions)) {
        return yield* new SchemaSynthesisError({
          reason: "invalid-plugin-schema",
          plugin: pluginName,
          use,
          path: "plugins",
          message: `[schema] plugin "${pluginName}" (${use}) Config must be an object/struct Schema (got non-object JSON Schema)`,
        });
      }

      const defKeys = Object.keys(compiledPluginDoc.definitions);
      const hasPrefixCollision = (prefix: string): boolean => {
        if (usedPrefixes.has(prefix) || Object.hasOwn(mergedDefs, prefix)) {
          return true;
        }
        for (const key of defKeys) {
          if (Object.hasOwn(mergedDefs, `${prefix}.${key}`)) {
            return true;
          }
        }
        return false;
      };
      const rawPrefix = `plugin.${sanitizeDefPrefix(use)}`;
      let candidatePrefix = rawPrefix;
      let suffix = 0;
      while (hasPrefixCollision(candidatePrefix)) {
        suffix += 1;
        candidatePrefix = `${rawPrefix}_${suffix}`;
      }
      usedPrefixes.add(candidatePrefix);

      configJsonSchema = rewritePluginDocRefs(
        compiledPluginDoc,
        candidatePrefix,
        mergedDefs,
      ) as Record<string, unknown>;
      const emptyResult = Schema.decodeUnknownResult(item.Config)(
        {},
        { onExcessProperty: "error" },
      );
      configRequired = Result.isFailure(emptyResult);
    }

    if (item.name && item.name.trim().length > 0) {
      const prevUse = seenNames.get(pluginName);
      if (prevUse !== undefined) {
        return yield* new SchemaSynthesisError({
          reason: "conflicting-plugin",
          plugin: pluginName,
          use,
          path: "plugins",
          message: `[schema] conflicting plugins share name "${pluginName}" ("${prevUse}" and "${use}")`,
        });
      }
      seenNames.set(pluginName, use);
    }

    pluginVariants.push({
      type: "object",
      title: pluginName,
      properties: {
        use: { type: "string", const: use },
        config: configJsonSchema,
      },
      required: configRequired ? ["use", "config"] : ["use"],
      additionalProperties: false,
    });
  }

  const rootSchema: Record<string, unknown> = { ...(coreDoc.schema as Record<string, unknown>) };
  const rootProps = isPlainRecord(rootSchema["properties"])
    ? { ...(rootSchema["properties"] as Record<string, unknown>) }
    : undefined;

  if (rootProps !== undefined && pluginVariants.length > 0) {
    const pluginsProp: Record<string, unknown> = isPlainRecord(rootProps["plugins"])
      ? { ...(rootProps["plugins"] as Record<string, unknown>) }
      : { type: "array" };
    const knownUses = sortedContributions.map((item) => item.use.trim());
    const fallbackVariant = {
      type: "object",
      properties: {
        use: {
          type: "string",
          minLength: 1,
          not: { enum: knownUses },
        },
        config: {
          type: "object",
          additionalProperties: true,
        },
      },
      required: ["use"],
      additionalProperties: false,
    };
    pluginsProp["items"] = {
      oneOf: [...pluginVariants, fallbackVariant],
    };
    rootProps["plugins"] = pluginsProp;
    rootSchema["properties"] = rootProps;
  }

  const orderedDoc: Record<string, unknown> = {
    $schema: JsonSchema.META_SCHEMA_URI_DRAFT_2020_12,
    ...(options?.id !== undefined ? { $id: options.id } : {}),
    ...(canonicalizeJson(rootSchema) as Record<string, unknown>),
    ...(Object.keys(mergedDefs).length > 0
      ? { $defs: canonicalizeJson(mergedDefs) as Record<string, unknown> }
      : {}),
  };

  // Place `$schema` and `$id` first, then canonical keys, then `$defs` last for readable diffs.
  const finalSchema: Record<string, unknown> = {
    $schema: orderedDoc["$schema"],
    ...(orderedDoc["$id"] !== undefined ? { $id: orderedDoc["$id"] } : {}),
  };
  for (const key of Object.keys(orderedDoc).sort(compareCodeUnit)) {
    if (key === "$schema" || key === "$id" || key === "$defs") continue;
    finalSchema[key] = orderedDoc[key];
  }
  if (orderedDoc["$defs"] !== undefined) {
    finalSchema["$defs"] = orderedDoc["$defs"];
  }

  return {
    schema: finalSchema,
    text: `${JSON.stringify(finalSchema, null, 2)}\n`,
  };
});

function assertContainedPath(realRoot: string, candidate: string, label: string): void {
  const realCandidate = realpathSync(candidate);
  const rel = relative(realRoot, realCandidate);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`${label} resolves outside project root (${realRoot})`);
  }
}

function assertSafeTaktenSchemaTarget(projectRoot: string): {
  readonly realOutDir: string;
  readonly realOutFile: string;
} {
  const absRoot = resolve(projectRoot);
  const rootStat = lstatSync(absRoot, { throwIfNoEntry: false });
  if (rootStat === undefined || !rootStat.isDirectory()) {
    throw new Error(`project root "${absRoot}" does not exist or is not a directory`);
  }
  const realRoot = realpathSync(absRoot);
  const candidateDir = join(realRoot, ".takten");
  const dirStat = lstatSync(candidateDir, { throwIfNoEntry: false });
  if (dirStat !== undefined) {
    if (dirStat.isSymbolicLink()) {
      throw new Error(`refusing symlink directory ".takten"`);
    }
    if (!dirStat.isDirectory()) {
      throw new Error(`".takten" exists and is not a directory`);
    }
    assertContainedPath(realRoot, candidateDir, ".takten");
  }

  const candidateFile = join(candidateDir, "takten.schema.json");
  const fileStat = lstatSync(candidateFile, { throwIfNoEntry: false });
  if (fileStat !== undefined) {
    if (fileStat.isSymbolicLink()) {
      throw new Error(`refusing symlink target ".takten/takten.schema.json"`);
    }
    if (!fileStat.isFile()) {
      throw new Error(`".takten/takten.schema.json" exists and is not a regular file`);
    }
    assertContainedPath(realRoot, candidateFile, ".takten/takten.schema.json");
  }
  return { realOutDir: candidateDir, realOutFile: candidateFile };
}

/**
 * Synthesizes `.takten/takten.schema.json` and writes it atomically inside `projectRoot`.
 */
export const writeTaktenSchema = Effect.fn("Lint.writeTaktenSchema")(function* (
  projectRoot: string,
  contributions: readonly PluginSchemaContribution[],
  options?: SynthesizeTaktenSchemaOptions,
): Effect.fn.Return<WriteTaktenSchemaResult, SchemaSynthesisError> {
  const synthesized = yield* synthesizeTaktenSchema(contributions, options);
  const absRoot = resolve(projectRoot);
  const reportFile = join(absRoot, ".takten", "takten.schema.json");
  const fs = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
  const pathSvc = Option.getOrUndefined(yield* Effect.serviceOption(Path.Path));

  const outcome = yield* Effect.gen(function* () {
    const { realOutDir, realOutFile } = yield* Effect.try({
      try: () => assertSafeTaktenSchemaTarget(absRoot),
      catch: (cause) => cause,
    });
    if (fs && pathSvc) {
      const existedBefore = lstatSync(realOutFile, { throwIfNoEntry: false }) !== undefined;
      const existing = yield* fs
        .readFileString(realOutFile)
        .pipe(Effect.catch(() => Effect.succeed(undefined)));
      if (existing === synthesized.text) return "unchanged" as const;
      yield* writeFileAtomic(realOutFile, synthesized.text).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, pathSvc),
      );
      yield* Effect.try({
        try: () => assertSafeTaktenSchemaTarget(absRoot),
        catch: (cause) => cause,
      });
      return existedBefore ? ("changed" as const) : ("created" as const);
    }
    yield* Effect.tryPromise({
      try: () => mkdir(realOutDir, { recursive: true }),
      catch: (cause) => cause,
    });
    yield* Effect.try({
      try: () => assertSafeTaktenSchemaTarget(absRoot),
      catch: (cause) => cause,
    });
    return yield* Effect.tryPromise({
      try: () => writeIfChanged(realOutFile, synthesized.text),
      catch: (cause) => cause,
    });
  }).pipe(
    Effect.mapError(
      (cause) =>
        new SchemaSynthesisError({
          reason: "write-failed",
          plugin: "core",
          path: ".takten/takten.schema.json",
          message: `[schema] failed to write ${reportFile}: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    ),
  );

  return {
    file: reportFile,
    changed: outcome !== "unchanged",
    outcome,
    ...synthesized,
  };
});

/**
 * Loads `takten.json` + all enabled plugins for `projectOrDir`, synthesizes `.takten/takten.schema.json`,
 * and writes it atomically to disk.
 */
export const generateProjectTaktenSchema = Effect.fn("Lint.generateProjectTaktenSchema")(function* (
  projectOrDir: Project | string,
  options?: SynthesizeTaktenSchemaOptions & {
    readonly plugins?: readonly PluginSchemaContribution[];
  },
): Effect.fn.Return<WriteTaktenSchemaResult, SchemaSynthesisError> {
  const project =
    typeof projectOrDir === "string"
      ? yield* Effect.tryPromise({
          try: () => loadProject(projectOrDir),
          catch: (cause) =>
            new SchemaSynthesisError({
              reason: "plugin-load-failed",
              plugin: "core",
              path: "takten.json",
              message: `[schema] failed to load project: ${cause instanceof Error ? cause.message : String(cause)}`,
            }),
        })
      : projectOrDir;

  const contributions: readonly PluginSchemaContribution[] =
    options?.plugins !== undefined
      ? options.plugins
      : yield* loadProjectPluginSpecs(project).pipe(
          Effect.map((specs) =>
            specs.map((spec) => ({
              use: spec.use,
              name: spec.plugin.name,
              Config: spec.plugin.Config,
            })),
          ),
          Effect.mapError(
            (err: ProjectPluginError) =>
              new SchemaSynthesisError({
                reason: "plugin-load-failed",
                plugin: err.use,
                use: err.use,
                path: err.configPath,
                message: err.message,
              }),
          ),
        );

  return yield* writeTaktenSchema(project.root, contributions, options);
});
