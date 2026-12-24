import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join, posix, relative, resolve, sep } from "node:path";
import { parse } from "@babel/parser";
import _traverse, { type Binding, type Node } from "@babel/traverse";
import {
  compareCodeUnit,
  ENGINE_ROOT,
  hasControlChar,
  ProblemError,
  problemFile,
  sha256Hex,
  type Problem,
  type Project,
  type ServerTarget,
} from "@takten/tools-host";

import type { OutputFile } from "./budget";
import type { MigrationManifestEntry } from "./migrations";
import { buildMark, markedFile } from "./output";
import { verifyWasm } from "./wasmImports";

/**
 * Official Bun 1.5.0 slim runtime pinned by its verified multi-platform OCI index digest
 * (`linux/amd64` + `linux/arm64`).
 */
export const ROOM_CONTAINER_BASE_IMAGE =
  "docker.io/oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d" as const;

/** Fixed template filenames emitted alongside `server.json` in an opted-in room container context. */
export const ROOM_CONTAINER_TEMPLATES = {
  dockerfile: "Dockerfile",
  ignore: ".dockerignore",
  environment: "ROOM_RUNTIME.md",
  compose: "compose.room.yaml",
} as const;

/** Default container runtime, health probe, and graceful shutdown budgets. */
export const ROOM_CONTAINER_DEFAULTS = {
  host: "0.0.0.0",
  port: 3000,
  maxRooms: 1,
  drainTimeoutMs: 210_000,
  settleTimeoutMs: 5_000,
  stopGracePeriodSeconds: 240,
  healthIntervalSeconds: 10,
  healthTimeoutSeconds: 3,
  healthStartPeriodSeconds: 30,
  healthRetries: 3,
  healthRequestTimeoutMs: 2_000,
} as const;

/** Mutually exclusive server build delivery modes. */
export type ServerDelivery =
  | { readonly roomContainer: true; readonly aot?: false }
  | { readonly roomContainer?: false; readonly aot?: boolean };

export type RoomContainerManifestFile = Pick<OutputFile, "path" | "bytes" | "sha256">;

/** Opted-in `roomContainer` section written into `server.json`. */
export interface RoomContainerManifest {
  readonly baseImage: string;
  readonly files: readonly RoomContainerManifestFile[];
}

/** Bounded export report attached to `ServerBuildReport` when `roomContainer: true`. */
export interface RoomContainerReport {
  readonly dockerfile: "Dockerfile";
  readonly ignore: ".dockerignore";
  readonly environment: "ROOM_RUNTIME.md";
  readonly compose: "compose.room.yaml";
  readonly runtimeFileCount: number;
  readonly runtimeBytes: number;
  readonly baseImage: string;
  readonly qualification: "exported";
}

export interface StagedBundleArtifact {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly kind: Bun.BuildArtifact["kind"];
}

export interface RoomContainerTemplateInput {
  readonly project: Project;
  readonly entry: string;
  readonly script: string;
  readonly buildId: string;
  readonly migrations: readonly MigrationManifestEntry[];
  readonly manifest: RoomContainerManifest;
  readonly activeEnvVars?: ReadonlySet<string>;
}

const traverse: typeof _traverse =
  typeof _traverse === "function"
    ? _traverse
    : (_traverse as unknown as { readonly default: typeof _traverse }).default;

const SERVER_MANIFEST_FILE = markedFile("server");
const RESERVED_CONTEXT_FILES: ReadonlySet<string> = new Set([
  SERVER_MANIFEST_FILE,
  ROOM_CONTAINER_TEMPLATES.dockerfile,
  ROOM_CONTAINER_TEMPLATES.ignore,
  ROOM_CONTAINER_TEMPLATES.environment,
  ROOM_CONTAINER_TEMPLATES.compose,
]);

const RESERVED_CONTEXT_FILES_LOWER: ReadonlySet<string> = new Set(
  [...RESERVED_CONTEXT_FILES].map((name) => name.toLowerCase()),
);

const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
const DOCKER_IGNORE_META_RE = /[*?[\]!#]/;
const NATIVE_BINARY_EXT_RE = /\.(?:node|dylib|dll|so)(?:\.\d+)*$/i;
const JS_ARTIFACT_EXT_RE = /\.[cm]?js$/i;
const URL_SPECIFIER_RE = /^https?:\/\//i;
const JS_SCANNER = new Bun.Transpiler({ loader: "js" });

/** Health probe script evaluated directly by Bun inside the container at runtime (zero `$` to avoid Compose interpolation). */
const HEALTHCHECK_SCRIPT =
  `const port = (process.env.PORT ?? '${ROOM_CONTAINER_DEFAULTS.port}').trim() || '${ROOM_CONTAINER_DEFAULTS.port}'; ` +
  `const res = await fetch('http://127.0.0.1:' + port + '/healthz', { signal: AbortSignal.timeout(${ROOM_CONTAINER_DEFAULTS.healthRequestTimeoutMs}) }); ` +
  `await res.body?.cancel(); ` +
  `if (!res.ok) process.exit(1);`;

function failRoomContainer(message: string, problems: readonly Problem[]): never {
  throw new ProblemError(message, [...problems]);
}

/**
 * Enforces the `ServerDelivery` mutual-exclusion contract and target restriction at runtime
 * before any staging directory is created.
 */
export function validateServerDelivery(target: ServerTarget, options?: ServerDelivery): void {
  const delivery = options as
    { readonly roomContainer?: boolean; readonly aot?: boolean } | undefined;
  if (delivery?.roomContainer !== true) return;
  if (delivery.aot === true) {
    failRoomContainer("[build] --room-container cannot be combined with --aot", [
      {
        severity: "error",
        code: "usage",
        target,
        message: "--room-container cannot be combined with --aot",
      },
    ]);
  }
  if (target !== "server") {
    failRoomContainer(
      `[build] --room-container is only valid for target "server" (received "${target}")`,
      [
        {
          severity: "error",
          code: "usage",
          target,
          message: `--room-container is only valid for target "server" (received "${target}")`,
        },
      ],
    );
  }
}

/** Returns true when `relPath` collides with `server.json` or any generated container template. */
export function isReservedContainerTemplatePath(relPath: string): boolean {
  return RESERVED_CONTEXT_FILES_LOWER.has(relPath.toLowerCase());
}

/**
 * Validates that a staged artifact path is a canonical relative POSIX path that can be expressed
 * literally in both Docker `COPY` JSON form and `.dockerignore` negation rules without ambiguity.
 */
export function validateContainerRelativePath(
  rawPath: string,
): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly reason: string } {
  if (rawPath.length === 0) {
    return { ok: false, reason: "path cannot be empty" };
  }
  if (hasControlChar(rawPath)) {
    return { ok: false, reason: "path cannot contain control characters" };
  }
  if (rawPath.includes("\\")) {
    return { ok: false, reason: 'path cannot contain backslashes ("\\")' };
  }
  if (rawPath.startsWith("/") || WINDOWS_DRIVE_RE.test(rawPath)) {
    return { ok: false, reason: "path must be relative to the build context" };
  }
  if (rawPath.endsWith("/")) {
    return { ok: false, reason: "path must name a regular file, not a directory" };
  }
  if (rawPath.includes("$")) {
    return {
      ok: false,
      reason: 'path cannot contain "$" (Docker expands $VAR references in COPY instructions)',
    };
  }
  if (DOCKER_IGNORE_META_RE.test(rawPath)) {
    return {
      ok: false,
      reason:
        "path contains characters (*, ?, [, ], !, #) that cannot be expressed literally in Docker ignore syntax",
    };
  }
  const segments = rawPath.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === ".") {
      return { ok: false, reason: 'path contains empty or "." segment' };
    }
    if (seg === "..") {
      return { ok: false, reason: 'path traversal ("..") is forbidden' };
    }
    if (seg.trim() !== seg) {
      return { ok: false, reason: "path segments cannot have leading or trailing whitespace" };
    }
  }
  const normalized = posix.normalize(rawPath);
  if (
    normalized !== rawPath ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../")
  ) {
    return { ok: false, reason: "path is not canonical" };
  }
  return { ok: true, path: normalized };
}

/**
 * Validates all staged bundle output paths before writing them into the staging directory so
 * invalid paths, template collisions, or duplicate destinations never touch disk.
 */
export function prepareStagedBundleArtifacts(
  artifacts: readonly StagedBundleArtifact[],
): readonly StagedBundleArtifact[] {
  const seen = new Map<string, string>();
  const problems: Problem[] = [];
  const prepared: StagedBundleArtifact[] = [];

  for (const artifact of artifacts) {
    const checked = validateContainerRelativePath(artifact.path);
    if (!checked.ok) {
      problems.push({
        severity: "error",
        code: "room-container",
        target: "server",
        file: artifact.path,
        message: `invalid room container runtime path "${artifact.path}": ${checked.reason}`,
      });
      continue;
    }
    const relPath = checked.path;
    if (relPath.endsWith(".map")) {
      problems.push({
        severity: "error",
        code: "room-container",
        target: "server",
        file: relPath,
        message: `source map "${relPath}" cannot be included in the room container runtime closure`,
      });
      continue;
    }
    if (isReservedContainerTemplatePath(relPath)) {
      problems.push({
        severity: "error",
        code: "room-container",
        target: "server",
        file: relPath,
        message: `runtime artifact "${relPath}" collides with a reserved room container context file`,
      });
      continue;
    }
    const lowerKey = relPath.toLowerCase();
    const existing = seen.get(lowerKey);
    if (existing !== undefined) {
      problems.push({
        severity: "error",
        code: "room-container",
        target: "server",
        file: relPath,
        message:
          existing === relPath
            ? `duplicate room container runtime path "${relPath}"`
            : `case-colliding room container runtime paths "${existing}" and "${relPath}"`,
      });
      continue;
    }
    seen.set(lowerKey, relPath);
    prepared.push({ ...artifact, path: relPath });
  }

  if (problems.length > 0) {
    failRoomContainer(
      `[build] room container runtime validation failed:\n${problems.map((p) => p.message).join("\n")}`,
      problems,
    );
  }
  return prepared;
}

const normalizeOutputPath = (raw: string): string => raw.replace(/^\.\//, "").replaceAll("\\", "/");

const isBuiltinKey = (id: string): boolean =>
  id === "bun" || id.startsWith("bun:") || id.startsWith("node:");

function buildImporterLookup(
  project: Project,
  metafile: Bun.BuildMetafile,
  retainedInputs: ReadonlySet<string>,
): {
  readonly bySpecifier: ReadonlyMap<string, string>;
  readonly byResolvedTarget: ReadonlyMap<string, string>;
} {
  const bySpecifier = new Map<string, string>();
  const byResolvedTarget = new Map<string, string>();
  for (const [inputKey, inputMeta] of Object.entries(metafile.inputs)) {
    if (isBuiltinKey(inputKey)) continue;
    const absImporter = resolve(inputKey);
    if (!retainedInputs.has(absImporter)) continue;
    const relImporter = problemFile(project, absImporter);
    for (const imp of inputMeta.imports) {
      if (imp.original !== undefined && !bySpecifier.has(imp.original)) {
        bySpecifier.set(imp.original, relImporter);
      }
      if (!bySpecifier.has(imp.path)) {
        bySpecifier.set(imp.path, relImporter);
      }
      if (!isBuiltinKey(imp.path) && !imp.external) {
        const absTarget = resolve(imp.path);
        if (!byResolvedTarget.has(absTarget)) {
          byResolvedTarget.set(absTarget, relImporter);
        }
      }
    }
  }
  return { bySpecifier, byResolvedTarget };
}

function collectRetainedInputs(metafile: Bun.BuildMetafile): Set<string> {
  const retained = new Set<string>();
  for (const outputMeta of Object.values(metafile.outputs)) {
    for (const [inputKey, usage] of Object.entries(outputMeta.inputs)) {
      if (usage.bytesInOutput > 0 && !isBuiltinKey(inputKey)) {
        retained.add(resolve(inputKey));
      }
    }
  }
  return retained;
}

function walkStagingFilesNoSymlinks(
  stagingDir: string,
  realStaging: string,
): { readonly files: Map<string, string>; readonly problems: Problem[] } {
  const files = new Map<string, string>();
  const problems: Problem[] = [];

  const walk = (absDir: string, relPrefix: string): void => {
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch (cause) {
      problems.push({
        severity: "error",
        code: "room-container",
        target: "server",
        ...(relPrefix.length > 0 && { file: relPrefix }),
        message: `cannot inspect staged directory "${relPrefix || "."}": ${cause instanceof Error ? cause.message : String(cause)}`,
      });
      return;
    }
    entries.sort((a, b) => compareCodeUnit(a.name, b.name));
    for (const entry of entries) {
      const rel = relPrefix.length === 0 ? entry.name : `${relPrefix}/${entry.name}`;
      const abs = join(absDir, entry.name);
      const st = lstatSync(abs, { throwIfNoEntry: false });
      if (!st) {
        problems.push({
          severity: "error",
          code: "room-container",
          target: "server",
          file: rel,
          message: `staged runtime file "${rel}" vanished during verification`,
        });
        continue;
      }
      if (st.isSymbolicLink()) {
        problems.push({
          severity: "error",
          code: "room-container",
          target: "server",
          file: rel,
          message: `symbolic link "${rel}" is forbidden in room container staging`,
        });
        continue;
      }
      if (st.isDirectory()) {
        walk(abs, rel);
        continue;
      }
      if (!st.isFile()) {
        problems.push({
          severity: "error",
          code: "room-container",
          target: "server",
          file: rel,
          message: `non-regular file "${rel}" is forbidden in room container staging`,
        });
        continue;
      }
      const realFile = realpathSync(abs);
      if (realFile !== realStaging && !realFile.startsWith(`${realStaging}${sep}`)) {
        problems.push({
          severity: "error",
          code: "room-container",
          target: "server",
          file: rel,
          message: `staged runtime file "${rel}" resolves outside the staging directory`,
        });
        continue;
      }
      files.set(rel, realFile);
    }
  };

  walk(stagingDir, "");
  return { files, problems };
}

const EFFECT_CONFIG_ARG_INDEX: ReadonlyMap<string, 0 | 1 | 2> = new Map([
  ["String", 0],
  ["NonEmptyString", 0],
  ["Number", 0],
  ["Finite", 0],
  ["Int", 0],
  ["Boolean", 0],
  ["Duration", 0],
  ["ByteSize", 0],
  ["Port", 0],
  ["LogLevel", 0],
  ["Redacted", 0],
  ["URL", 0],
  ["Date", 0],
  ["string", 0],
  ["nonEmptyString", 0],
  ["number", 0],
  ["finite", 0],
  ["int", 0],
  ["integer", 0],
  ["boolean", 0],
  ["duration", 0],
  ["byteSize", 0],
  ["port", 0],
  ["logLevel", 0],
  ["redacted", 0],
  ["url", 0],
  ["date", 0],
  ["schema", 1],
  ["Literal", 1],
  ["Literals", 1],
  ["Array", 1],
  ["literal", 1],
  ["literals", 1],
  ["array", 1],
  ["Record", 2],
  ["record", 2],
]);

const EFFECT_CONFIG_MODULE_RE = /(?:^|\/)effect\/(?:dist|src)\/Config\.[cm]?[jt]s$/;
const ENV_VAR_NAME_RE = /^[A-Z][A-Z0-9_]+$/;
const MODULE_BUILTIN_SOURCES: ReadonlySet<string> = new Set(["module", "node:module"]);

function staticEnvKeyOf(node: unknown): string | undefined {
  const direct = staticStringOf(node);
  if (direct !== undefined) return direct;
  if (!node || typeof node !== "object") return undefined;
  const n = node as { readonly type?: string; readonly elements?: readonly unknown[] };
  if (n.type === "ArrayExpression" && Array.isArray(n.elements) && n.elements.length === 1) {
    return staticStringOf(n.elements[0]);
  }
  return undefined;
}

function memberPropName(node: unknown): string | undefined {
  if (!node || typeof node !== "object") return undefined;
  const n = node as {
    readonly type?: string;
    readonly computed?: boolean;
    readonly property?: { readonly type?: string; readonly name?: string };
  };
  if (n.type !== "MemberExpression") return undefined;
  if (!n.computed) {
    return n.property?.type === "Identifier" ? n.property.name : undefined;
  }
  return staticStringOf(n.property);
}

function isEnvObjectOrAlias(
  node: unknown,
  getBinding: (name: string) => unknown,
  hasBinding: (name: string) => boolean,
  envAliasBindings: ReadonlySet<unknown>,
): boolean {
  if (isEnvMemberObject(node, hasBinding)) return true;
  if (!node || typeof node !== "object") return false;
  const n = node as { readonly type?: string; readonly name?: string };
  if (n.type === "Identifier" && typeof n.name === "string") {
    const binding = getBinding(n.name);
    return binding !== undefined && envAliasBindings.has(binding);
  }
  return false;
}

function recordDestructuredObjectKeys(
  pattern: { readonly properties: readonly unknown[] },
  envVars: Set<string>,
): void {
  for (const prop of pattern.properties) {
    const p = prop as {
      readonly type?: string;
      readonly computed?: boolean;
      readonly key?: { readonly type?: string; readonly name?: string };
    };
    if (p.type !== "ObjectProperty") continue;
    if (!p.computed && p.key?.type === "Identifier" && typeof p.key.name === "string") {
      envVars.add(p.key.name);
    } else {
      const key = staticStringOf(p.key);
      if (key !== undefined) envVars.add(key);
    }
  }
}

function canonicalCommentLabel(project: Project, absPath: string): string {
  const relProject = relative(project.root, absPath).replaceAll("\\", "/");
  if (relProject !== "" && relProject !== ".." && !relProject.startsWith("../")) {
    return relProject;
  }
  const relEngine = relative(ENGINE_ROOT, absPath).replaceAll("\\", "/");
  if (relEngine !== "" && relEngine !== ".." && !relEngine.startsWith("../")) {
    return `<takten>/${relEngine}`;
  }
  return problemFile(project, absPath);
}

function staticStringOf(node: unknown): string | undefined {
  if (!node || typeof node !== "object") return undefined;
  const n = node as {
    readonly type?: string;
    readonly value?: unknown;
    readonly expressions?: readonly unknown[];
    readonly quasis?: readonly {
      readonly value?: { readonly cooked?: string | null; readonly raw?: string };
    }[];
  };
  if (n.type === "StringLiteral" && typeof n.value === "string") {
    return n.value;
  }
  if (n.type === "TemplateLiteral" && Array.isArray(n.expressions) && n.expressions.length === 0) {
    const quasi = n.quasis?.[0]?.value;
    if (quasi) return quasi.cooked ?? quasi.raw;
  }
  return undefined;
}

function isImportMetaProperty(node: unknown, propName: string): boolean {
  if (!node || typeof node !== "object") return false;
  const n = node as {
    readonly type?: string;
    readonly computed?: boolean;
    readonly object?: {
      readonly type?: string;
      readonly meta?: { readonly name?: string };
      readonly property?: { readonly name?: string };
    };
    readonly property?: { readonly type?: string; readonly name?: string };
  };
  if (n.type !== "MemberExpression") return false;
  if (
    n.object?.type !== "MetaProperty" ||
    n.object.meta?.name !== "import" ||
    n.object.property?.name !== "meta"
  ) {
    return false;
  }
  if (!n.computed) {
    return n.property?.type === "Identifier" && n.property.name === propName;
  }
  return staticStringOf(n.property) === propName;
}

function isEnvMemberObject(node: unknown, hasBinding: (name: string) => boolean): boolean {
  if (!node || typeof node !== "object") return false;
  const n = node as {
    readonly type?: string;
    readonly computed?: boolean;
    readonly object?: { readonly type?: string; readonly name?: string };
    readonly property?: { readonly type?: string; readonly name?: string };
  };
  if (n.type !== "MemberExpression") return false;
  if (n.object?.type !== "Identifier") return false;
  const root = n.object.name;
  if ((root !== "process" && root !== "Bun") || hasBinding(root)) return false;
  if (!n.computed) {
    return n.property?.type === "Identifier" && n.property.name === "env";
  }
  return staticStringOf(n.property) === "env";
}

function validateClosureSpecifier(
  artifactPath: string,
  origin: string,
  spec: string,
  artifactPaths: ReadonlySet<string>,
  kindLabel: string,
  problems: Problem[],
): void {
  if (isBuiltin(spec)) return;
  if (URL_SPECIFIER_RE.test(spec)) {
    problems.push({
      severity: "error",
      code: "room-container",
      target: "server",
      file: origin,
      message: `${kindLabel} "${spec}" is forbidden in a self-contained room container`,
    });
    return;
  }
  if (spec.startsWith("./") || spec.startsWith("../")) {
    const baseDir = posix.dirname(artifactPath);
    const resolvedRel = posix.normalize(baseDir === "." ? spec : posix.join(baseDir, spec));
    if (resolvedRel === ".." || resolvedRel.startsWith("../") || !artifactPaths.has(resolvedRel)) {
      problems.push({
        severity: "error",
        code: "room-container",
        target: "server",
        file: origin,
        message: `${kindLabel} "${spec}" does not resolve to a staged file in the room container closure`,
      });
    }
    return;
  }
  problems.push({
    severity: "error",
    code: "room-container",
    target: "server",
    file: origin,
    message: `${kindLabel} "${spec}" requires a workspace install and cannot run in the isolated room container`,
  });
}

function analyzeEmittedJsArtifact(input: {
  readonly project: Project;
  readonly artifactPath: string;
  readonly code: string;
  readonly artifactPaths: ReadonlySet<string>;
  readonly metafile: Bun.BuildMetafile;
}): { readonly problems: Problem[]; readonly envVars: Set<string> } {
  const { project, artifactPath, code, artifactPaths, metafile } = input;
  const problems: Problem[] = [];
  const envVars = new Set<string>();

  const knownCommentLabels = new Set<string>();
  for (const key of Object.keys(metafile.inputs)) {
    if (isBuiltinKey(key)) continue;
    knownCommentLabels.add(key);
    knownCommentLabels.add(canonicalCommentLabel(project, resolve(key)));
  }

  let ast;
  try {
    ast = parse(code, { sourceType: "module", allowReturnOutsideFunction: false });
  } catch (cause) {
    problems.push({
      severity: "error",
      code: "room-container",
      target: "server",
      file: artifactPath,
      message: `failed to parse emitted JavaScript "${artifactPath}" during closure verification: ${cause instanceof Error ? cause.message : String(cause)}`,
    });
    return { problems, envVars };
  }

  const moduleHeaders: Array<{ readonly line: number; readonly file: string }> = [];
  for (const comment of ast.comments ?? []) {
    if (comment.type !== "CommentLine" || !comment.value.startsWith(" ")) continue;
    const label = comment.value.slice(1);
    const line = comment.loc?.start.line;
    if (line !== undefined && knownCommentLabels.has(label)) {
      moduleHeaders.push({ line, file: label });
    }
  }
  moduleHeaders.sort((a, b) => a.line - b.line);

  const originAtLine = (line: number | undefined): string => {
    if (line === undefined || moduleHeaders.length === 0) return artifactPath;
    let lo = 0;
    let hi = moduleHeaders.length - 1;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (moduleHeaders[mid]!.line <= line) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best >= 0 ? moduleHeaders[best]!.file : artifactPath;
  };

  const checkUrlImportMeta = (node: {
    readonly loc?: { readonly start: { readonly line: number } } | null;
    readonly arguments: readonly unknown[];
  }) => {
    const origin = originAtLine(node.loc?.start.line);
    const spec = staticStringOf(node.arguments[0]);
    if (spec === undefined) {
      problems.push({
        severity: "error",
        code: "room-container",
        target: "server",
        file: origin,
        message:
          "dynamic file reference new URL(..., import.meta.url) cannot be verified for a self-contained room container; import assets statically or embed them",
      });
      return;
    }
    if (URL_SPECIFIER_RE.test(spec)) return;
    const clean = spec.split(/[?#]/, 1)[0] ?? "";
    if (clean.length === 0 || clean.startsWith("/") || WINDOWS_DRIVE_RE.test(clean)) {
      problems.push({
        severity: "error",
        code: "room-container",
        target: "server",
        file: origin,
        message: `runtime file URL "${spec}" (via new URL(..., import.meta.url)) must resolve to a staged relative file in the room container closure`,
      });
      return;
    }
    const baseDir = posix.dirname(artifactPath);
    const resolvedRel = posix.normalize(baseDir === "." ? clean : posix.join(baseDir, clean));
    if (
      resolvedRel === "." ||
      resolvedRel === ".." ||
      resolvedRel.startsWith("../") ||
      !artifactPaths.has(resolvedRel)
    ) {
      problems.push({
        severity: "error",
        code: "room-container",
        target: "server",
        file: origin,
        message: `runtime file URL "${spec}" (via new URL(..., import.meta.url)) does not resolve to a staged file in the room container closure`,
      });
    }
  };

  const moduleNamespaceBindings = new Set<unknown>();
  const createRequireFactoryBindings = new Set<unknown>();
  const requireAliasBindings = new Set<unknown>();
  const envAliasBindings = new Set<unknown>();

  const isRequireAliasCall = (
    callee: { readonly type?: string; readonly name?: string },
    getBinding: (name: string) => unknown,
  ): boolean => {
    if (callee.type !== "Identifier" || typeof callee.name !== "string") return false;
    const binding = getBinding(callee.name);
    return binding !== undefined && requireAliasBindings.has(binding);
  };

  const isModuleBuiltinLoadCall = (
    node: unknown,
    getBinding: (name: string) => unknown,
    hasBinding: (name: string) => boolean,
  ): boolean => {
    if (!node || typeof node !== "object") return false;
    const n = node as {
      readonly type?: string;
      readonly callee?: { readonly type?: string; readonly name?: string };
      readonly arguments?: readonly unknown[];
    };
    if (n.type !== "CallExpression" || !n.callee || !Array.isArray(n.arguments)) return false;
    const spec = staticStringOf(n.arguments[0]);
    if (spec === undefined || !MODULE_BUILTIN_SOURCES.has(spec)) return false;
    return (
      (n.callee.type === "Identifier" && n.callee.name === "require" && !hasBinding("require")) ||
      isImportMetaProperty(n.callee, "require") ||
      isRequireAliasCall(n.callee, getBinding)
    );
  };

  const isStaticModuleImportCall = (node: unknown): boolean => {
    if (!node || typeof node !== "object") return false;
    const n = node as {
      readonly type?: string;
      readonly callee?: { readonly type?: string };
      readonly arguments?: readonly unknown[];
      readonly source?: unknown;
    };
    if (n.type === "ImportExpression") {
      const spec = staticStringOf(n.source);
      return spec !== undefined && MODULE_BUILTIN_SOURCES.has(spec);
    }
    if (n.type === "CallExpression" && n.callee?.type === "Import" && Array.isArray(n.arguments)) {
      const spec = staticStringOf(n.arguments[0]);
      return spec !== undefined && MODULE_BUILTIN_SOURCES.has(spec);
    }
    return false;
  };

  const isBuiltinModuleExpr = (
    node: unknown,
    getBinding: (name: string) => unknown,
    hasBinding: (name: string) => boolean,
  ): boolean => {
    if (!node || typeof node !== "object") return false;
    const n = node as {
      readonly type?: string;
      readonly name?: string;
      readonly argument?: unknown;
      readonly object?: unknown;
    };
    if (n.type === "Identifier" && typeof n.name === "string") {
      const binding = getBinding(n.name);
      return binding !== undefined && moduleNamespaceBindings.has(binding);
    }
    if (n.type === "AwaitExpression") {
      return isStaticModuleImportCall(n.argument);
    }
    if (n.type === "MemberExpression" && memberPropName(n) === "default") {
      return isBuiltinModuleExpr(n.object, getBinding, hasBinding);
    }
    return isModuleBuiltinLoadCall(node, getBinding, hasBinding);
  };

  const isCreateRequireCallee = (
    callee: unknown,
    getBinding: (name: string) => unknown,
    hasBinding: (name: string) => boolean,
  ): boolean => {
    if (!callee || typeof callee !== "object") return false;
    const c = callee as {
      readonly type?: string;
      readonly name?: string;
      readonly object?: unknown;
    };
    if (c.type === "Identifier" && typeof c.name === "string") {
      const binding = getBinding(c.name);
      return binding !== undefined && createRequireFactoryBindings.has(binding);
    }
    if (c.type === "MemberExpression" && memberPropName(c) === "createRequire") {
      return isBuiltinModuleExpr(c.object, getBinding, hasBinding);
    }
    return false;
  };

  const isCreateRequireCall = (
    node: unknown,
    getBinding: (name: string) => unknown,
    hasBinding: (name: string) => boolean,
  ): boolean => {
    if (!node || typeof node !== "object") return false;
    const n = node as { readonly type?: string; readonly callee?: unknown };
    return n.type === "CallExpression" && isCreateRequireCallee(n.callee, getBinding, hasBinding);
  };

  const isRequireAliasExpr = (
    node: unknown,
    getBinding: (name: string) => unknown,
    hasBinding: (name: string) => boolean,
  ): boolean => {
    if (isImportMetaProperty(node, "require")) return true;
    if (isCreateRequireCall(node, getBinding, hasBinding)) return true;
    if (!node || typeof node !== "object") return false;
    const n = node as { readonly type?: string; readonly name?: string };
    if (n.type === "Identifier" && typeof n.name === "string") {
      const binding = getBinding(n.name);
      return binding !== undefined && requireAliasBindings.has(binding);
    }
    return false;
  };

  type EffectConfigInfo =
    | { readonly kind: "namespace" }
    | { readonly kind: "method"; readonly argIndex: 0 | 1 | 2 }
    | { readonly kind: "none" };
  const NONE_CONFIG: EffectConfigInfo = { kind: "none" };
  const NS_CONFIG: EffectConfigInfo = { kind: "namespace" };
  const configBindings = new Map<Binding, EffectConfigInfo>();
  const resolvingEffectConfig = new Set<Binding>();

  type ObjectProperty = Extract<Node, { type: "ObjectProperty" }>;
  const objectPropertyTargetName = ({ value }: ObjectProperty): string | undefined => {
    const target = value.type === "AssignmentPattern" ? value.left : value;
    return target.type === "Identifier" ? target.name : undefined;
  };

  const configProperty = (source: EffectConfigInfo, prop: ObjectProperty): EffectConfigInfo => {
    if (source.kind !== "namespace") return NONE_CONFIG;
    const key =
      !prop.computed && prop.key.type === "Identifier" ? prop.key.name : staticStringOf(prop.key);
    const argIndex = key === undefined ? undefined : EFFECT_CONFIG_ARG_INDEX.get(key);
    return argIndex === undefined ? NONE_CONFIG : { kind: "method", argIndex };
  };

  const resolveEffectConfigBinding = (binding: Binding | undefined): EffectConfigInfo => {
    if (!binding) return NONE_CONFIG;
    const known = configBindings.get(binding);
    if (known) return known;
    if (
      !binding.constant ||
      !binding.path.isVariableDeclarator() ||
      resolvingEffectConfig.has(binding)
    ) {
      return NONE_CONFIG;
    }
    // Before a declaration is visited, only immutable sources have a stable identity.
    const { id, init } = binding.path.node;
    resolvingEffectConfig.add(binding);
    try {
      const source = resolveEffectConfigExpr(init, (name) => {
        const dependency = binding.path.scope.getBinding(name);
        return dependency?.constant ? dependency : undefined;
      });
      if (id.type === "Identifier") return source;
      if (id.type === "ObjectPattern") {
        for (const prop of id.properties) {
          if (
            prop.type === "ObjectProperty" &&
            objectPropertyTargetName(prop) === binding.identifier.name
          ) {
            return configProperty(source, prop);
          }
        }
      }
      return NONE_CONFIG;
    } finally {
      resolvingEffectConfig.delete(binding);
    }
  };

  const resolveEffectConfigExpr = (
    node: unknown,
    getBinding: (name: string) => Binding | undefined,
  ): EffectConfigInfo => {
    if (!node || typeof node !== "object") return NONE_CONFIG;
    const n = node as {
      readonly type?: string;
      readonly name?: string;
      readonly object?: unknown;
    };
    if (n.type === "Identifier" && typeof n.name === "string") {
      return resolveEffectConfigBinding(getBinding(n.name));
    }
    if (n.type === "MemberExpression") {
      const objInfo = resolveEffectConfigExpr(n.object, getBinding);
      if (objInfo.kind === "namespace") {
        const prop = memberPropName(n);
        const argIndex = prop !== undefined ? EFFECT_CONFIG_ARG_INDEX.get(prop) : undefined;
        if (argIndex !== undefined) return { kind: "method", argIndex };
      }
    }
    return NONE_CONFIG;
  };

  const checkRequireArguments = (
    args: readonly unknown[],
    origin: string,
    kindLabel: string,
  ): void => {
    const spec = staticStringOf(args[0]);
    if (spec === undefined) {
      problems.push({
        severity: "error",
        code: "room-container",
        target: "server",
        file: origin,
        message: `dynamic ${kindLabel}(...) cannot be verified for a self-contained room container; use a static import`,
      });
    } else {
      validateClosureSpecifier(
        artifactPath,
        origin,
        spec,
        artifactPaths,
        `runtime ${kindLabel}`,
        problems,
      );
    }
  };

  traverse(ast, {
    Program(path) {
      // Pre-register live emitted Effect Config functions (e.g. `String6`, `Int2`, `Redacted2`, `schema`)
      // and namespace export objects (`var exports_Config = {}; __export(exports_Config, ...)`)
      // declared inside the bundled `effect/dist/Config.js` module section.
      for (const stmt of path.node.body) {
        const origin = originAtLine(stmt.loc?.start.line);
        if (!EFFECT_CONFIG_MODULE_RE.test(origin)) continue;
        if (stmt.type === "FunctionDeclaration" && stmt.id) {
          const argIndex = EFFECT_CONFIG_ARG_INDEX.get(stmt.id.name.replace(/\d+$/, ""));
          const binding = path.scope.getBinding(stmt.id.name);
          if (argIndex !== undefined && binding !== undefined) {
            configBindings.set(binding, { kind: "method", argIndex });
          }
        } else if (stmt.type === "VariableDeclaration") {
          for (const decl of stmt.declarations) {
            if (decl.id.type !== "Identifier") continue;
            const binding = path.scope.getBinding(decl.id.name);
            if (binding === undefined) continue;
            if (decl.id.name.startsWith("exports_")) {
              configBindings.set(binding, NS_CONFIG);
              continue;
            }
            const argIndex = EFFECT_CONFIG_ARG_INDEX.get(decl.id.name.replace(/\d+$/, ""));
            if (argIndex !== undefined) {
              configBindings.set(binding, { kind: "method", argIndex });
            }
          }
        } else if (
          stmt.type === "ExpressionStatement" &&
          stmt.expression.type === "CallExpression" &&
          stmt.expression.callee.type === "Identifier" &&
          stmt.expression.callee.name.startsWith("__export") &&
          stmt.expression.arguments[0]?.type === "Identifier"
        ) {
          const binding = path.scope.getBinding(stmt.expression.arguments[0].name);
          if (binding !== undefined) {
            configBindings.set(binding, NS_CONFIG);
          }
        }
      }
    },
    ImportDeclaration(path) {
      const src = path.node.source.value;
      if (MODULE_BUILTIN_SOURCES.has(src)) {
        for (const spec of path.node.specifiers) {
          const binding = path.scope.getBinding(spec.local.name);
          if (binding === undefined) continue;
          if (spec.type === "ImportNamespaceSpecifier" || spec.type === "ImportDefaultSpecifier") {
            moduleNamespaceBindings.add(binding);
          } else if (spec.type === "ImportSpecifier") {
            const imported =
              spec.imported.type === "Identifier" ? spec.imported.name : spec.imported.value;
            if (imported === "createRequire") {
              createRequireFactoryBindings.add(binding);
            }
          }
        }
        return;
      }
      if (src === "effect") {
        for (const spec of path.node.specifiers) {
          if (spec.type !== "ImportSpecifier") continue;
          const imported =
            spec.imported.type === "Identifier" ? spec.imported.name : spec.imported.value;
          if (imported === "Config") {
            const binding = path.scope.getBinding(spec.local.name);
            if (binding !== undefined) configBindings.set(binding, NS_CONFIG);
          }
        }
        return;
      }
      if (src === "effect/Config") {
        for (const spec of path.node.specifiers) {
          const binding = path.scope.getBinding(spec.local.name);
          if (binding === undefined) continue;
          if (spec.type === "ImportNamespaceSpecifier" || spec.type === "ImportDefaultSpecifier") {
            configBindings.set(binding, NS_CONFIG);
          } else if (spec.type === "ImportSpecifier") {
            const imported =
              spec.imported.type === "Identifier" ? spec.imported.name : spec.imported.value;
            const argIndex = EFFECT_CONFIG_ARG_INDEX.get(imported);
            if (argIndex !== undefined) configBindings.set(binding, { kind: "method", argIndex });
          }
        }
      }
    },
    VariableDeclarator(path) {
      const { id, init } = path.node;
      if (!init) return;
      const getBinding = (name: string) => path.scope.getBinding(name);
      const hasBinding = (name: string) => path.scope.hasBinding(name);
      if (id.type === "Identifier") {
        const binding = getBinding(id.name);
        if (binding === undefined) return;
        if (isBuiltinModuleExpr(init, getBinding, hasBinding)) {
          moduleNamespaceBindings.add(binding);
          return;
        }
        if (isCreateRequireCallee(init, getBinding, hasBinding)) {
          createRequireFactoryBindings.add(binding);
          return;
        }
        if (isRequireAliasExpr(init, getBinding, hasBinding)) {
          requireAliasBindings.add(binding);
          return;
        }
        if (isEnvObjectOrAlias(init, getBinding, hasBinding, envAliasBindings)) {
          envAliasBindings.add(binding);
          return;
        }
        // Preserve the emitted Effect exports registered by Program, including namespace stubs.
        if (!configBindings.has(binding)) {
          configBindings.set(binding, resolveEffectConfigExpr(init, getBinding));
        }
        return;
      }
      if (id.type === "ObjectPattern") {
        if (
          init.type === "Identifier" &&
          (init.name === "process" || init.name === "Bun") &&
          !hasBinding(init.name)
        ) {
          for (const prop of id.properties) {
            if (prop.type !== "ObjectProperty") continue;
            const keyName =
              !prop.computed && prop.key.type === "Identifier"
                ? prop.key.name
                : staticStringOf(prop.key);
            if (keyName === "env" && prop.value.type === "Identifier") {
              const b = getBinding(prop.value.name);
              if (b !== undefined) envAliasBindings.add(b);
            }
          }
          return;
        }
        if (isBuiltinModuleExpr(init, getBinding, hasBinding)) {
          for (const prop of id.properties) {
            if (prop.type !== "ObjectProperty") continue;
            const keyName =
              !prop.computed && prop.key.type === "Identifier"
                ? prop.key.name
                : staticStringOf(prop.key);
            if (keyName === "createRequire" && prop.value.type === "Identifier") {
              const b = getBinding(prop.value.name);
              if (b !== undefined) createRequireFactoryBindings.add(b);
            }
          }
          return;
        }
        const source = resolveEffectConfigExpr(init, getBinding);
        for (const prop of id.properties) {
          if (prop.type !== "ObjectProperty") continue;
          const name = objectPropertyTargetName(prop);
          const binding = name === undefined ? undefined : getBinding(name);
          if (binding) configBindings.set(binding, configProperty(source, prop));
        }
        if (isEnvObjectOrAlias(init, getBinding, hasBinding, envAliasBindings)) {
          recordDestructuredObjectKeys(id, envVars);
        }
      }
    },
    AssignmentExpression: {
      exit(path) {
        const getBinding = (name: string) => path.scope.getBinding(name);
        const hasBinding = (name: string) => path.scope.hasBinding(name);
        const { left, right, operator } = path.node;
        if (left.type !== "Identifier" && left.type !== "ObjectPattern") return;
        const source = resolveEffectConfigExpr(right, getBinding);
        const assign = (binding: Binding, value: EffectConfigInfo) => {
          // A skipped branch or deferred function can leave the previous value reachable.
          if (resolveEffectConfigBinding(binding).kind !== "none") {
            const boundary = path.findParent(
              (parent) =>
                parent.isFunction() ||
                parent.isProgram() ||
                parent.isConditional() ||
                parent.isLogicalExpression() ||
                parent.isSwitchStatement() ||
                parent.isTryStatement() ||
                parent.isLoop(),
            );
            const owner = binding.scope.getFunctionParent() ?? binding.scope.getProgramParent();
            if (operator !== "=" || boundary !== owner.path) return;
          }
          configBindings.set(binding, value);
        };
        if (left.type === "ObjectPattern") {
          for (const prop of left.properties) {
            if (prop.type !== "ObjectProperty") continue;
            const name = objectPropertyTargetName(prop);
            const binding = name === undefined ? undefined : getBinding(name);
            if (binding) assign(binding, configProperty(source, prop));
          }
          return;
        }
        const binding = getBinding(left.name);
        if (!binding) return;
        assign(binding, source);

        if (isBuiltinModuleExpr(path.node.right, getBinding, hasBinding)) {
          moduleNamespaceBindings.add(binding);
          return;
        }
        if (isCreateRequireCallee(path.node.right, getBinding, hasBinding)) {
          createRequireFactoryBindings.add(binding);
          return;
        }
        if (isRequireAliasExpr(path.node.right, getBinding, hasBinding)) {
          requireAliasBindings.add(binding);
          return;
        }
        if (isEnvObjectOrAlias(path.node.right, getBinding, hasBinding, envAliasBindings)) {
          envAliasBindings.add(binding);
        }
      },
    },
    ImportExpression(path) {
      const origin = originAtLine(path.node.loc?.start.line);
      const spec = staticStringOf(path.node.source);
      if (spec === undefined) {
        problems.push({
          severity: "error",
          code: "room-container",
          target: "server",
          file: origin,
          message:
            "dynamic import(...) cannot be verified for a self-contained room container; use a static import",
        });
      }
    },
    CallExpression(path) {
      const { callee, arguments: args } = path.node;
      const origin = originAtLine(path.node.loc?.start.line);
      const getBinding = (name: string) => path.scope.getBinding(name);
      const hasBinding = (name: string) => path.scope.hasBinding(name);

      // 1. Dynamic import(expr) (represented as CallExpression with callee.type === "Import" in Babel 7)
      if (callee.type === "Import") {
        const spec = staticStringOf(args[0]);
        if (spec === undefined) {
          problems.push({
            severity: "error",
            code: "room-container",
            target: "server",
            file: origin,
            message:
              "dynamic import(...) cannot be verified for a self-contained room container; use a static import",
          });
        }
        return;
      }

      // 2. Chained direct `createRequire(import.meta.url)("./x")`, `make(...)("./x")`,
      //    `m.createRequire(...)("./x")`, `(await import("node:module")).createRequire(...)("./x")`,
      //    or `require("node:module").createRequire(...)("./x")`
      if (isCreateRequireCall(callee, getBinding, hasBinding)) {
        checkRequireArguments(args, origin, "createRequire");
        return;
      }

      // 2b. `req.resolve("./x")` or `createRequire(import.meta.url).resolve("./x")`
      if (
        callee.type === "MemberExpression" &&
        memberPropName(callee) === "resolve" &&
        ((callee.object.type === "Identifier" &&
          callee.object.name === "require" &&
          !hasBinding("require")) ||
          isRequireAliasExpr(callee.object, getBinding, hasBinding))
      ) {
        checkRequireArguments(args, origin, "require.resolve");
        return;
      }

      // 3. Unshadowed require(...), Bun-lowered `__require(...)`, or assigned `createRequire(...)` factory
      if (
        (callee.type === "Identifier" && callee.name === "require" && !hasBinding("require")) ||
        isRequireAliasCall(callee, getBinding)
      ) {
        checkRequireArguments(args, origin, "require");
        return;
      }

      // 4. import.meta.require(...) / import.meta.resolve(...)
      if (isImportMetaProperty(callee, "require")) {
        checkRequireArguments(args, origin, "import.meta.require");
        return;
      }
      if (isImportMetaProperty(callee, "resolve")) {
        checkRequireArguments(args, origin, "import.meta.resolve");
        return;
      }

      // 5. Effect Config.*("ENV_VAR") reads in the live emitted bundle (both Bun-renamed direct calls
      //    like `String6("TICKET_SECRET")` / `schema(String5, "DATABASE_URL")` and member calls)
      if (!EFFECT_CONFIG_MODULE_RE.test(origin)) {
        const config = resolveEffectConfigExpr(callee, getBinding);
        if (config.kind === "method") {
          const key = staticEnvKeyOf(args[config.argIndex]);
          if (key !== undefined && ENV_VAR_NAME_RE.test(key)) envVars.add(key);
        }
      }
    },
    NewExpression(path) {
      const { callee, arguments: args } = path.node;
      if (
        callee.type === "Identifier" &&
        callee.name === "URL" &&
        !path.scope.hasBinding("URL") &&
        args.length >= 2 &&
        isImportMetaProperty(args[1], "url")
      ) {
        checkUrlImportMeta(path.node);
      }
    },
    MemberExpression(path) {
      if (
        !isEnvObjectOrAlias(
          path.node.object,
          (name) => path.scope.getBinding(name),
          (name) => path.scope.hasBinding(name),
          envAliasBindings,
        )
      ) {
        return;
      }
      const prop = memberPropName(path.node);
      if (prop !== undefined) envVars.add(prop);
    },
  });

  return { problems, envVars };
}

export interface InspectedRoomContainerClosure {
  readonly manifest: RoomContainerManifest;
  readonly activeEnvVars: ReadonlySet<string>;
}

/**
 * Verifies the complete runtime closure for a bundled room container in private staging and
 * returns both the validated manifest and the active environment variables referenced by the bundle.
 */
export function inspectRoomContainerClosure(input: {
  readonly project: Project;
  readonly stagingDir: string;
  readonly entryScript: string;
  readonly artifacts: readonly StagedBundleArtifact[];
  readonly metafile: Bun.BuildMetafile;
  readonly read: ReadonlyMap<string, Uint8Array>;
}): InspectedRoomContainerClosure {
  const { project, stagingDir, entryScript, metafile, read } = input;
  const artifacts = prepareStagedBundleArtifacts(input.artifacts);
  const problems: Problem[] = [];
  const activeEnvVars = new Set<string>();

  const entryCheck = validateContainerRelativePath(entryScript);
  if (!entryCheck.ok) {
    problems.push({
      severity: "error",
      code: "room-container",
      target: "server",
      file: entryScript,
      message: `invalid server entry script "${entryScript}": ${entryCheck.reason}`,
    });
  } else if (isReservedContainerTemplatePath(entryCheck.path)) {
    problems.push({
      severity: "error",
      code: "room-container",
      target: "server",
      file: entryCheck.path,
      message: `server entry script "${entryCheck.path}" collides with a reserved context file`,
    });
  }

  const entryMatches = artifacts.filter((a) => a.path === entryScript);
  if (entryMatches.length !== 1) {
    problems.push({
      severity: "error",
      code: "room-container",
      target: "server",
      file: entryScript,
      message:
        entryMatches.length === 0
          ? `manifest script "${entryScript}" is missing from the staged runtime closure`
          : `manifest script "${entryScript}" appears ${entryMatches.length} times in the runtime closure`,
    });
  }

  const retainedInputs = collectRetainedInputs(metafile);
  const { bySpecifier, byResolvedTarget } = buildImporterLookup(project, metafile, retainedInputs);
  const artifactByPath = new Map(artifacts.map((a) => [a.path, a]));
  const artifactPaths = new Set(artifactByPath.keys());

  // 1. Reject host-specific native binaries anywhere in retained inputs or emitted outputs.
  for (const absInput of retainedInputs) {
    if (NATIVE_BINARY_EXT_RE.test(absInput)) {
      const importer = byResolvedTarget.get(absInput) ?? problemFile(project, absInput);
      problems.push({
        severity: "error",
        code: "room-container",
        target: "server",
        file: importer,
        message: `native binary dependency "${problemFile(project, absInput)}" cannot be packaged into a portable Linux room container`,
      });
    }
  }
  for (const artifact of artifacts) {
    if (NATIVE_BINARY_EXT_RE.test(artifact.path)) {
      problems.push({
        severity: "error",
        code: "room-container",
        target: "server",
        file: artifact.path,
        message: `native binary artifact "${artifact.path}" cannot be packaged into a portable Linux room container`,
      });
    }
  }

  // 2. Verify every emitted JS artifact only imports Bun/Node built-ins or staged closure files,
  //    has no unverifiable dynamic loaders or missing `new URL(..., import.meta.url)` targets,
  //    and record the environment variables actively read by the bundle.
  for (const artifact of artifacts) {
    if (!JS_ARTIFACT_EXT_RE.test(artifact.path)) continue;
    const code = new TextDecoder().decode(artifact.bytes);
    const scanned = JS_SCANNER.scanImports(code);
    for (const imp of scanned) {
      const spec = imp.path;
      if (isBuiltin(spec)) continue;
      const origin = bySpecifier.get(spec) ?? artifact.path;
      validateClosureSpecifier(
        artifact.path,
        origin,
        spec,
        artifactPaths,
        URL_SPECIFIER_RE.test(spec)
          ? "runtime URL import"
          : spec.startsWith("./") || spec.startsWith("../")
            ? "relative runtime import"
            : "external runtime import",
        problems,
      );
    }
    const astAnalysis = analyzeEmittedJsArtifact({
      project,
      artifactPath: artifact.path,
      code,
      artifactPaths,
      metafile,
    });
    problems.push(...astAnalysis.problems);
    for (const envName of astAnalysis.envVars) {
      activeEnvVars.add(envName);
    }
  }

  // 3. Verify every retained `.wasm` input has a corresponding emitted `.wasm` asset with matching frozen bytes.
  const emittedWasmByInput = new Map<string, string>();
  for (const [outKey, outMeta] of Object.entries(metafile.outputs)) {
    const relOut = normalizeOutputPath(outKey);
    if (!relOut.endsWith(".wasm")) continue;
    for (const [inputKey, usage] of Object.entries(outMeta.inputs)) {
      if (usage.bytesInOutput > 0 && !isBuiltinKey(inputKey)) {
        emittedWasmByInput.set(resolve(inputKey), relOut);
      }
    }
  }

  for (const absInput of retainedInputs) {
    if (!absInput.endsWith(".wasm")) continue;
    const importer = byResolvedTarget.get(absInput) ?? problemFile(project, absInput);
    const emittedPath = emittedWasmByInput.get(absInput);
    if (emittedPath === undefined) {
      problems.push({
        severity: "error",
        code: "room-container",
        target: "server",
        file: importer,
        message: `required WASM binding "${problemFile(project, absInput)}" has no emitted asset in the server release`,
      });
      continue;
    }
    const stagedArtifact = artifactByPath.get(emittedPath);
    if (stagedArtifact === undefined) {
      problems.push({
        severity: "error",
        code: "room-container",
        target: "server",
        file: importer,
        message: `required WASM asset "${emittedPath}" for "${problemFile(project, absInput)}" is missing from staged outputs`,
      });
      continue;
    }
    try {
      verifyWasm(absInput, stagedArtifact.bytes);
    } catch (error) {
      problems.push({
        severity: "error",
        code: "room-container",
        target: "server",
        file: importer,
        message: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    const frozen = read.get(absInput);
    if (
      frozen !== undefined &&
      (frozen.byteLength !== stagedArtifact.bytes.byteLength ||
        sha256Hex(frozen) !== sha256Hex(stagedArtifact.bytes))
    ) {
      problems.push({
        severity: "error",
        code: "room-container",
        target: "server",
        file: importer,
        message: `WASM asset "${emittedPath}" bytes diverged from captured input "${problemFile(project, absInput)}"`,
      });
    }
  }

  // 4. Verify the actual staged filesystem: no symlinks, no extraneous files, exact byte & digest match.
  const realStaging = realpathSync(stagingDir);
  const { files: onDisk, problems: fsProblems } = walkStagingFilesNoSymlinks(
    stagingDir,
    realStaging,
  );
  problems.push(...fsProblems);

  for (const diskRel of onDisk.keys()) {
    if (!artifactPaths.has(diskRel)) {
      problems.push({
        severity: "error",
        code: "room-container",
        target: "server",
        file: diskRel,
        message: `unexpected file "${diskRel}" found in room container staging`,
      });
    }
  }

  const manifestFiles: RoomContainerManifestFile[] = [];
  const sortedArtifacts = [...artifacts].sort((a, b) => compareCodeUnit(a.path, b.path));
  for (const artifact of sortedArtifacts) {
    const absDisk = onDisk.get(artifact.path);
    if (absDisk === undefined) {
      problems.push({
        severity: "error",
        code: "room-container",
        target: "server",
        file: artifact.path,
        message: `staged runtime file "${artifact.path}" is missing from staging directory`,
      });
      continue;
    }
    const diskBytes = new Uint8Array(readFileSync(absDisk));
    const expectedHash = sha256Hex(artifact.bytes);
    const actualHash = sha256Hex(diskBytes);
    if (diskBytes.byteLength !== artifact.bytes.byteLength || actualHash !== expectedHash) {
      problems.push({
        severity: "error",
        code: "room-container",
        target: "server",
        file: artifact.path,
        message: `staged runtime file "${artifact.path}" changed on disk (expected ${expectedHash}, got ${actualHash})`,
      });
      continue;
    }
    manifestFiles.push({
      path: artifact.path,
      bytes: diskBytes.byteLength,
      sha256: actualHash,
    });
  }

  if (problems.length > 0) {
    failRoomContainer(
      `[build] room container closure check failed:\n${problems.map((p) => p.message).join("\n")}`,
      problems,
    );
  }

  return {
    manifest: {
      baseImage: ROOM_CONTAINER_BASE_IMAGE,
      files: manifestFiles,
    },
    activeEnvVars,
  };
}

/**
 * Verifies the complete runtime closure for a bundled room container in private staging:
 * - Path safety, duplicate/collision rejection, and exact entry script membership.
 * - Zero unresolved external packages, dynamic loaders, missing file URLs, or host native binaries.
 * - Complete WASM closure with verified frozen bytes.
 * - Exact regular-file on-disk byte and SHA-256 parity in staging with zero symlinks or extras.
 */
export function verifyRoomContainerClosure(input: {
  readonly project: Project;
  readonly stagingDir: string;
  readonly entryScript: string;
  readonly artifacts: readonly StagedBundleArtifact[];
  readonly metafile: Bun.BuildMetafile;
  readonly read: ReadonlyMap<string, Uint8Array>;
}): RoomContainerManifest {
  return inspectRoomContainerClosure(input).manifest;
}

/**
 * Renders a deny-by-default `.dockerignore` permitting only `server.json`, validated runtime
 * files, and the exact parent directories needed to reach nested runtime payloads.
 */
export function renderRoomContainerDockerignore(manifest: RoomContainerManifest): string {
  const allowedFiles = [SERVER_MANIFEST_FILE, ...manifest.files.map((f) => f.path)].sort(
    compareCodeUnit,
  );
  const parentDirs = new Set<string>();
  for (const file of allowedFiles) {
    const parts = file.split("/");
    for (let i = 1; i < parts.length; i++) {
      parentDirs.add(parts.slice(0, i).join("/"));
    }
  }
  const orderedDirs = [...parentDirs].sort((a, b) => {
    const depthDiff = a.split("/").length - b.split("/").length;
    return depthDiff !== 0 ? depthDiff : compareCodeUnit(a, b);
  });

  const lines: string[] = [
    `# Generated by ${buildMark("server")} (room-container)`,
    "# Deny everything by default; allow only server.json, validated runtime files, and required parent directories.",
    "*",
  ];
  for (const dir of orderedDirs) {
    lines.push(`!${dir}`);
    lines.push(`${dir}/*`);
  }
  for (const file of allowedFiles) {
    lines.push(`!${file}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Renders a portable non-root Dockerfile directly from the validated manifest.
 * Never scans directories or executes project code.
 */
export function renderRoomContainerDockerfile(input: {
  readonly script: string;
  readonly manifest: RoomContainerManifest;
}): string {
  const { script, manifest } = input;
  const scriptMatches = manifest.files.filter((file) => file.path === script);
  if (scriptMatches.length !== 1) {
    failRoomContainer(
      `[build] cannot render Dockerfile: manifest script "${script}" must appear in roomContainer.files exactly once`,
      [
        {
          severity: "error",
          code: "room-container",
          target: "server",
          file: script,
          message: `manifest script "${script}" must appear in roomContainer.files exactly once`,
        },
      ],
    );
  }
  const copyPaths = [SERVER_MANIFEST_FILE, ...manifest.files.map((file) => file.path)];
  for (const relPath of copyPaths) {
    const checked = validateContainerRelativePath(relPath);
    if (!checked.ok) {
      failRoomContainer(
        `[build] cannot render Dockerfile: invalid path "${relPath}": ${checked.reason}`,
        [
          {
            severity: "error",
            code: "room-container",
            target: "server",
            file: relPath,
            message: `invalid Dockerfile COPY path "${relPath}": ${checked.reason}`,
          },
        ],
      );
    }
  }

  const copyLines = copyPaths.map(
    (relPath) =>
      `COPY --chown=bun:bun [${JSON.stringify(relPath)}, ${JSON.stringify(`/app/${relPath}`)}]`,
  );

  const healthcheckCmd = JSON.stringify(["bun", "--no-install", "-e", HEALTHCHECK_SCRIPT]);
  const entrypointCmd = JSON.stringify(["bun", "--no-install", `/app/${script}`]);

  return [
    `# Generated by ${buildMark("server")} (room-container)`,
    "# Build directly from the exported server output directory (no workspace copy or bun install).",
    "",
    `FROM ${manifest.baseImage}`,
    "",
    "WORKDIR /app",
    "",
    "RUN mkdir -p /app /data && chown bun:bun /app /data",
    "",
    ...copyLines,
    "",
    `ENV NODE_ENV=production \\`,
    `    HOST=${ROOM_CONTAINER_DEFAULTS.host} \\`,
    `    PORT=${ROOM_CONTAINER_DEFAULTS.port}`,
    "",
    `EXPOSE ${ROOM_CONTAINER_DEFAULTS.port}`,
    "",
    "USER bun",
    "",
    "STOPSIGNAL SIGTERM",
    "",
    `HEALTHCHECK --interval=${ROOM_CONTAINER_DEFAULTS.healthIntervalSeconds}s --timeout=${ROOM_CONTAINER_DEFAULTS.healthTimeoutSeconds}s --start-period=${ROOM_CONTAINER_DEFAULTS.healthStartPeriodSeconds}s --retries=${ROOM_CONTAINER_DEFAULTS.healthRetries} \\`,
    `  CMD ${healthcheckCmd}`,
    "",
    `ENTRYPOINT ${entrypointCmd}`,
    "",
  ].join("\n");
}

interface ActiveEnvSpec {
  readonly name: string;
  readonly category: "listener" | "routing" | "secrets" | "storage" | "auth" | "rooms" | "ops";
  readonly required: string;
  readonly defaultValue: string;
  readonly composeValue: string;
  readonly description: string;
}

function deriveActiveEnvSpecs(input: RoomContainerTemplateInput): readonly ActiveEnvSpec[] {
  const { project, migrations, activeEnvVars } = input;
  const hasMigrations = migrations.length > 0;
  const hasPostgres = project.config.services?.postgres !== undefined;
  const hasRedis = project.config.services?.redis !== undefined;
  const hasRustfs = project.config.services?.rustfs !== undefined;
  const hasWechat = project.config.targets.wechat !== undefined;
  const hasDouyin = project.config.targets.douyin !== undefined;

  const isActive = (name: string, fallback = false): boolean =>
    activeEnvVars === undefined ? fallback : activeEnvVars.has(name);

  const catalog: readonly (ActiveEnvSpec & { readonly include: boolean })[] = [
    {
      include: true,
      name: "NODE_ENV",
      category: "listener",
      required: "Fixed (image)",
      defaultValue: "`production`",
      composeValue: '"production"',
      description: "Production runtime mode set in the container image.",
    },
    {
      include: true,
      name: "HOST",
      category: "listener",
      required: "Optional",
      defaultValue: `\`${ROOM_CONTAINER_DEFAULTS.host}\``,
      composeValue: `"\${HOST:-${ROOM_CONTAINER_DEFAULTS.host}}"`,
      description: "Bind interface inside the container.",
    },
    {
      include: true,
      name: "PORT",
      category: "listener",
      required: "Optional",
      defaultValue: `\`${ROOM_CONTAINER_DEFAULTS.port}\``,
      composeValue: `"\${PORT:-${ROOM_CONTAINER_DEFAULTS.port}}"`,
      description:
        "HTTP/WebSocket listener port. The built-in `/healthz` probe targets `127.0.0.1:${PORT}` at runtime.",
    },
    {
      include: isActive("REGION"),
      name: "REGION",
      category: "routing",
      required: "Required for regional room servers",
      defaultValue: "None",
      composeValue: '"${REGION:-}"',
      description:
        "Active region identifier (e.g. `cn` or `global`). Must match the compiled region manifest.",
    },
    {
      include: isActive("CLIENT_ORIGIN"),
      name: "CLIENT_ORIGIN",
      category: "routing",
      required: "Required for regional room servers",
      defaultValue: "None",
      composeValue: '"${CLIENT_ORIGIN:-}"',
      description:
        "Allowed Web client origin (`https://...`) for CORS and upgrade origin checks. No default domain is embedded.",
    },
    {
      include: isActive("API_ORIGIN"),
      name: "API_ORIGIN",
      category: "routing",
      required: "Required for regional room servers",
      defaultValue: "None",
      composeValue: '"${API_ORIGIN:-}"',
      description:
        "Public HTTPS API origin advertised for this region. Supplied at deployment time.",
    },
    {
      include: isActive("ROOM_ORIGIN"),
      name: "ROOM_ORIGIN",
      category: "routing",
      required: "Required for regional room servers",
      defaultValue: "None",
      composeValue: '"${ROOM_ORIGIN:-}"',
      description:
        "Public WSS room origin used to compose regional join ticket URLs. Supplied at deployment time.",
    },
    {
      include: isActive("TICKET_SECRET", true),
      name: "TICKET_SECRET",
      category: "secrets",
      required: "Required",
      defaultValue: "None (runtime secret)",
      composeValue: '"${TICKET_SECRET:?TICKET_SECRET must be set}"',
      description: isActive("ACCESS_TOKEN_SECRET")
        ? "High-entropy HMAC signing secret (>= 32 bytes) for room join tickets. Must never be a placeholder or shared with `ACCESS_TOKEN_SECRET`."
        : "High-entropy HMAC signing secret (>= 32 bytes) for room join tickets. Must never be a placeholder or low-entropy value.",
    },
    {
      include: isActive("ACCESS_TOKEN_SECRET"),
      name: "ACCESS_TOKEN_SECRET",
      category: "secrets",
      required: "Required when session auth is enabled",
      defaultValue: "None (runtime secret)",
      composeValue: '"${ACCESS_TOKEN_SECRET:-}"',
      description:
        "High-entropy signing secret (>= 32 bytes) for player session access tokens, distinct from `TICKET_SECRET`.",
    },
    {
      include: isActive("ACCESS_KEY_ID"),
      name: "ACCESS_KEY_ID",
      category: "secrets",
      required: "Required when session auth is enabled",
      defaultValue: "None",
      composeValue: '"${ACCESS_KEY_ID:-}"',
      description: "Active signing key identifier (`kid`) paired with `ACCESS_TOKEN_SECRET`.",
    },
    {
      include: isActive("DATABASE_URL") || hasMigrations || hasPostgres,
      name: "DATABASE_URL",
      category: "storage",
      required: hasMigrations || hasPostgres ? "Required" : "Optional",
      defaultValue: hasPostgres ? "None (PostgreSQL URL)" : "`sqlite:///data/room.db`",
      composeValue: hasPostgres
        ? '"${DATABASE_URL:?DATABASE_URL must be set}"'
        : '"${DATABASE_URL:-sqlite:///data/room.db}"',
      description:
        "Database connection URL. Use a writable path under `/data` for SQLite (e.g. `sqlite:///data/room.db`) or an external PostgreSQL URL.",
    },
    {
      include: isActive("ALLOW_GUEST"),
      name: "ALLOW_GUEST",
      category: "auth",
      required: "Optional",
      defaultValue: "`false`",
      composeValue: '"${ALLOW_GUEST:-false}"',
      description:
        "Set to `true` only when Web guest sessions are explicitly enabled for this deployment.",
    },
    {
      include: isActive("WECHAT_APP_ID") || isActive("WECHAT_APP_SECRET"),
      name: "WECHAT_APP_ID",
      category: "auth",
      required: hasWechat ? "Optional pair (WeChat target active)" : "Optional pair",
      defaultValue: "None",
      composeValue: '"${WECHAT_APP_ID:-}"',
      description:
        "WeChat Mini Game app ID. Must be provided together with `WECHAT_APP_SECRET` (partial pairs fail startup).",
    },
    {
      include: isActive("WECHAT_APP_ID") || isActive("WECHAT_APP_SECRET"),
      name: "WECHAT_APP_SECRET",
      category: "auth",
      required: hasWechat ? "Optional pair (WeChat target active)" : "Optional pair",
      defaultValue: "None (runtime secret)",
      composeValue: '"${WECHAT_APP_SECRET:-}"',
      description: "WeChat Mini Game app secret paired with `WECHAT_APP_ID`.",
    },
    {
      include: isActive("DOUYIN_APP_ID") || isActive("DOUYIN_APP_SECRET"),
      name: "DOUYIN_APP_ID",
      category: "auth",
      required: hasDouyin ? "Optional pair (Douyin target active)" : "Optional pair",
      defaultValue: "None",
      composeValue: '"${DOUYIN_APP_ID:-}"',
      description:
        "Douyin Mini Game app ID. Must be provided together with `DOUYIN_APP_SECRET` (partial pairs fail startup).",
    },
    {
      include: isActive("DOUYIN_APP_ID") || isActive("DOUYIN_APP_SECRET"),
      name: "DOUYIN_APP_SECRET",
      category: "auth",
      required: hasDouyin ? "Optional pair (Douyin target active)" : "Optional pair",
      defaultValue: "None (runtime secret)",
      composeValue: '"${DOUYIN_APP_SECRET:-}"',
      description: "Douyin Mini Game app secret paired with `DOUYIN_APP_ID`.",
    },
    {
      include: isActive("MAX_ROOMS"),
      name: "MAX_ROOMS",
      category: "rooms",
      required: "Optional",
      defaultValue: `\`${ROOM_CONTAINER_DEFAULTS.maxRooms}\``,
      composeValue: `"\${MAX_ROOMS:-${ROOM_CONTAINER_DEFAULTS.maxRooms}}"`,
      description: "Maximum simultaneous active rooms owned by this container process.",
    },
    {
      include: isActive("DRAIN_TIMEOUT_MS"),
      name: "DRAIN_TIMEOUT_MS",
      category: "rooms",
      required: "Optional",
      defaultValue: `\`${ROOM_CONTAINER_DEFAULTS.drainTimeoutMs}\` (210s)`,
      composeValue: `"\${DRAIN_TIMEOUT_MS:-${ROOM_CONTAINER_DEFAULTS.drainTimeoutMs}}"`,
      description:
        "Maximum time an active room may continue draining after `SIGTERM` before forced settlement.",
    },
    {
      include: isActive("SETTLE_TIMEOUT_MS"),
      name: "SETTLE_TIMEOUT_MS",
      category: "rooms",
      required: "Optional",
      defaultValue: `\`${ROOM_CONTAINER_DEFAULTS.settleTimeoutMs}\` (5s)`,
      composeValue: `"\${SETTLE_TIMEOUT_MS:-${ROOM_CONTAINER_DEFAULTS.settleTimeoutMs}}"`,
      description: "Hard deadline for persisting match settlement snapshots before forced closure.",
    },
    {
      include: isActive("LOG_LEVEL"),
      name: "LOG_LEVEL",
      category: "ops",
      required: "Optional",
      defaultValue: "`info`",
      composeValue: '"${LOG_LEVEL:-info}"',
      description: "Structured `@takten/log` verbosity (`debug`, `info`, `warn`, `error`).",
    },
    {
      include: isActive("TRUST_PROXY"),
      name: "TRUST_PROXY",
      category: "ops",
      required: "Optional",
      defaultValue: "`false`",
      composeValue: '"${TRUST_PROXY:-false}"',
      description:
        "Enable only when running behind a trusted reverse proxy that sets forwarded headers.",
    },
    {
      include: isActive("REDIS_URL") || hasRedis,
      name: "REDIS_URL",
      category: "storage",
      required: hasRedis ? "Required (services.redis configured)" : "Optional",
      defaultValue: "None (runtime secret)",
      composeValue: hasRedis ? '"${REDIS_URL:?REDIS_URL must be set}"' : '"${REDIS_URL:-}"',
      description: "Redis connection URL for configured cache or coordination features.",
    },
    {
      include: isActive("S3_ENDPOINT") || hasRustfs,
      name: "S3_ENDPOINT",
      category: "storage",
      required: "Optional (services.rustfs configured)",
      defaultValue: "None",
      composeValue: '"${S3_ENDPOINT:-}"',
      description: "S3-compatible object storage endpoint URL.",
    },
    {
      include: isActive("S3_ACCESS_KEY_ID") || hasRustfs,
      name: "S3_ACCESS_KEY_ID",
      category: "storage",
      required: "Optional (services.rustfs configured)",
      defaultValue: "None (runtime secret)",
      composeValue: '"${S3_ACCESS_KEY_ID:-}"',
      description: "S3-compatible object storage access key ID.",
    },
    {
      include: isActive("S3_SECRET_ACCESS_KEY") || hasRustfs,
      name: "S3_SECRET_ACCESS_KEY",
      category: "storage",
      required: "Optional (services.rustfs configured)",
      defaultValue: "None (runtime secret)",
      composeValue: '"${S3_SECRET_ACCESS_KEY:-}"',
      description: "S3-compatible object storage secret access key.",
    },
    {
      include: isActive("S3_BUCKET") || hasRustfs,
      name: "S3_BUCKET",
      category: "storage",
      required: "Optional (services.rustfs configured)",
      defaultValue: "None",
      composeValue: '"${S3_BUCKET:-}"',
      description: "Target bucket name for object storage writes.",
    },
  ];

  return catalog.filter((item) => item.include).map(({ include: _include, ...spec }) => spec);
}

/**
 * Renders a generic, platform-neutral `compose.room.yaml` with runtime-only environment
 * references, writable `/data` volume, `PORT`-aware health check, and `SIGTERM` stop budget.
 */
export function renderRoomContainerCompose(input: RoomContainerTemplateInput): string {
  const specs = deriveActiveEnvSpecs(input);
  const envLines = specs.map((spec) => `      ${spec.name}: ${spec.composeValue}`);
  const portExpr = `\${PORT:-${ROOM_CONTAINER_DEFAULTS.port}}`;

  return [
    `# Generated by ${buildMark("server")} (room-container)`,
    `# Project: ${input.project.config.name} | Build ID: ${input.buildId}`,
    "# Generic Compose service with runtime-only environment references and no platform-specific routing labels.",
    `# Operator check: verify your deployment platform honors stop_grace_period >= ${ROOM_CONTAINER_DEFAULTS.stopGracePeriodSeconds}s before replacing a live owner.`,
    "",
    "services:",
    "  room-server:",
    "    build:",
    "      context: .",
    `      dockerfile: ${ROOM_CONTAINER_TEMPLATES.dockerfile}`,
    "    stop_signal: SIGTERM",
    `    stop_grace_period: ${ROOM_CONTAINER_DEFAULTS.stopGracePeriodSeconds}s`,
    "    ports:",
    `      - "${portExpr}:${portExpr}"`,
    "    environment:",
    ...envLines,
    "    volumes:",
    "      - room_data:/data",
    "    healthcheck:",
    "      test:",
    '        - "CMD"',
    '        - "bun"',
    '        - "--no-install"',
    '        - "-e"',
    `        - ${JSON.stringify(HEALTHCHECK_SCRIPT)}`,
    `      interval: ${ROOM_CONTAINER_DEFAULTS.healthIntervalSeconds}s`,
    `      timeout: ${ROOM_CONTAINER_DEFAULTS.healthTimeoutSeconds}s`,
    `      start_period: ${ROOM_CONTAINER_DEFAULTS.healthStartPeriodSeconds}s`,
    `      retries: ${ROOM_CONTAINER_DEFAULTS.healthRetries}`,
    "",
    "volumes:",
    "  room_data: {}",
    "",
  ].join("\n");
}

/**
 * Renders `ROOM_RUNTIME.md` documenting active runtime environment variables, writable volume
 * ownership, `/healthz` vs `/readyz` semantics, graceful `SIGTERM` shutdown budgets, and startup errors.
 */
export function renderRoomContainerRuntimeDoc(input: RoomContainerTemplateInput): string {
  const { project, entry, script, buildId, migrations, manifest } = input;
  const serverCfg = project.config.server;
  const apiPrefix = serverCfg?.apiPrefix ?? "/api";
  const rpcPrefix = serverCfg?.rpcPrefix ?? "/rpc";
  const wsPrefix = serverCfg?.wsPrefix ?? "/rooms";
  const specs = deriveActiveEnvSpecs(input);
  const activeNames = new Set(specs.map((spec) => spec.name));
  const hasDatabase = activeNames.has("DATABASE_URL") || migrations.length > 0;
  const hasDrainEnvs = activeNames.has("DRAIN_TIMEOUT_MS") || activeNames.has("SETTLE_TIMEOUT_MS");

  const validationNotes: string[] = [];
  const activeSecretVars = ["TICKET_SECRET", "ACCESS_TOKEN_SECRET", "ACCESS_KEY_ID"].filter((n) =>
    activeNames.has(n),
  );
  if (activeSecretVars.length > 0) {
    validationNotes.push(
      `Missing, weak, placeholder, or invalid runtime secrets (${activeSecretVars.map((n) => `\`${n}\``).join(", ")}) fail startup before admission.`,
    );
  }
  const activeProviderPairs: string[] = [];
  if (activeNames.has("WECHAT_APP_ID") || activeNames.has("WECHAT_APP_SECRET")) {
    activeProviderPairs.push("`WECHAT_APP_ID`/`WECHAT_APP_SECRET`");
  }
  if (activeNames.has("DOUYIN_APP_ID") || activeNames.has("DOUYIN_APP_SECRET")) {
    activeProviderPairs.push("`DOUYIN_APP_ID`/`DOUYIN_APP_SECRET`");
  }
  if (activeProviderPairs.length > 0) {
    validationNotes.push(
      `Partial provider credential pairs (${activeProviderPairs.join(", ")}) fail startup before admission.`,
    );
  }
  if (activeNames.has("REGION") || activeNames.has("CLIENT_ORIGIN")) {
    validationNotes.push(
      "Missing or invalid regional routing settings (`REGION`, `CLIENT_ORIGIN`, `API_ORIGIN`, `ROOM_ORIGIN`) fail startup before admission.",
    );
  }
  if (hasDatabase) {
    validationNotes.push(
      "An unwritable or unreachable `DATABASE_URL` location fails startup before readiness is published.",
    );
  }
  if (validationNotes.length === 0) {
    validationNotes.push(
      "Invalid runtime configuration fails startup before the listener is advertised ready.",
    );
  }

  const envRows = specs.map(
    (spec) =>
      `| \`${spec.name}\` | ${spec.required} | ${spec.defaultValue} | ${spec.description} |`,
  );
  const runtimeFileRows = manifest.files.map(
    (file) => `| \`${file.path}\` | ${file.bytes} | \`${file.sha256}\` |`,
  );

  return [
    `# Room Container Runtime Reference (${project.config.name})`,
    "",
    `Generated by ${buildMark("server")} (\`room-container\`).`,
    "",
    "## Export Summary",
    "",
    `- **Entry**: \`${entry}\``,
    `- **Script**: \`${script}\``,
    `- **Build ID**: \`${buildId}\``,
    `- **Base Image**: \`${manifest.baseImage}\``,
    `- **Compiled Migrations**: ${migrations.length}`,
    `- **Active Route Prefixes**: HTTP API \`${apiPrefix}\`, RPC \`${rpcPrefix}\`, Room WS \`${wsPrefix}\`, Liveness \`/healthz\`, Readiness \`/readyz\``,
    "",
    "Build directly from this directory with no workspace checkout or `bun install`:",
    "",
    "```bash",
    "docker build -t room-server:local .",
    "```",
    "",
    "## Runtime Environment Variables",
    "",
    "Only environment variables actively referenced by this server entry (or its configured storage/services) are listed below. Supply all secrets, public origins, and deployment routing outside the image via runtime environment variables or your secret store. No credential values, public domain defaults, or platform-specific routing labels are embedded in this context.",
    "",
    "| Variable | Requirement | Default | Notes |",
    "| --- | --- | --- | --- |",
    ...envRows,
    "",
    "## Writable Volume Ownership (`/data`)",
    "",
    "- The container runs as the non-root `bun` user (`uid=1000`, `gid=1000`).",
    hasDatabase
      ? "- `/data` is created and owned by `bun:bun` inside the image for configured persistence (such as SQLite at `sqlite:///data/room.db`). Mounted host directories or persistent volumes attached to `/data` **must** be writable by `uid=1000:gid=1000` (`bun:bun`); a read-only or root-owned mount fails startup before readiness is published."
      : "- `/data` is created and owned by `bun:bun` inside the image so configured persistence can be attached later. This server entry does not configure a database URL or bundled SQL migrations.",
    "",
    "## Health & Readiness Semantics",
    "",
    `- **Liveness (\`GET /healthz\`)**: Container \`HEALTHCHECK\` runs Bun directly against \`http://127.0.0.1:\${PORT}/healthz\` every ${ROOM_CONTAINER_DEFAULTS.healthIntervalSeconds}s (timeout ${ROOM_CONTAINER_DEFAULTS.healthTimeoutSeconds}s, start period ${ROOM_CONTAINER_DEFAULTS.healthStartPeriodSeconds}s, ${ROOM_CONTAINER_DEFAULTS.healthRetries} retries, ${ROOM_CONTAINER_DEFAULTS.healthRequestTimeoutMs}ms request timeout). Liveness remains healthy during drain so active matches are not terminated prematurely.`,
    "- **Readiness (`GET /readyz`)**: Controls load-balancer admission. Returns `200` once startup finishes and returns `503` immediately when draining begins or a backing health probe fails.",
    "",
    "## Graceful Shutdown & Stop Budgets (`SIGTERM`)",
    "",
    `- \`ENTRYPOINT\` uses exec-form \`["bun", "--no-install", "/app/${script}"]\` with \`STOPSIGNAL SIGTERM\` so PID 1 receives \`SIGTERM\` directly.`,
    hasDrainEnvs
      ? `- Active drain/settlement env budgets: \`DRAIN_TIMEOUT_MS=${ROOM_CONTAINER_DEFAULTS.drainTimeoutMs}\` (210s) + \`SETTLE_TIMEOUT_MS=${ROOM_CONTAINER_DEFAULTS.settleTimeoutMs}\` (5s) + cleanup headroom <= Compose \`stop_grace_period: ${ROOM_CONTAINER_DEFAULTS.stopGracePeriodSeconds}s\`.`
      : `- Compose configures \`stop_grace_period: ${ROOM_CONTAINER_DEFAULTS.stopGracePeriodSeconds}s\` so the server's \`SIGTERM\` drain handler can settle active rooms before forced termination.`,
    "- **Operator requirement**: Before replacing a live room owner, verify that the target runtime/orchestrator honors the effective stop interval (`>= 240s`, or active drain + settlement + cleanup budget) before sending `SIGKILL`.",
    "",
    "## Startup Validation & Missing-Setting Errors",
    "",
    ...validationNotes.map((line) => `- ${line}`),
    "- Failures identify the offending setting name or filesystem path without disclosing secret values.",
    "",
    "## Verified Runtime Payload",
    "",
    "Embedded authored documents, baked navigation, and bundled SQL migrations are accounted for inside their containing script output.",
    "",
    "| Path | Bytes | SHA-256 |",
    "| --- | ---: | --- |",
    ...runtimeFileRows,
    "",
  ].join("\n");
}
