import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import type { UniformType } from "@takten/render";
import { isPlainRecord, type Project } from "@takten/tools-host";

import { resolveInsideProject } from "../i18n";
import { ShaderChecker } from "./check";
import { emitTargetCode, renderShadersModule } from "./emit";
import { tokenizeWgsl } from "./lex";
import { parseCommentDirectives, ShaderParser } from "./parse";
import {
  compareKeys,
  computePackedParamLayout,
  computeStd140Layout,
  deriveShaderNameFromFile,
  SHADER_CACHE_VERSION,
  SHADER_EXTENSION,
  ShaderCompileError,
  ShaderDiscoveryError,
  toShaderExportName,
  validateShaderName,
  type CompiledProjectShaders,
  type CompiledShader,
  type CompileProjectShadersOptions,
} from "./types";

/** Relative directory paths checked for project unified shaders (`src/shaders`, `<entryDir>/shaders`, `<assets>/shaders`). */
export function shaderSourceRoots(project: Project): readonly string[] {
  const roots = new Set<string>(["src/shaders"]);
  const assetsRel = relative(project.root, project.assetsDir).replaceAll("\\", "/");
  if (assetsRel && !assetsRel.startsWith("..") && assetsRel !== ".") {
    roots.add(posix.normalize(`${assetsRel}/shaders`));
  } else if (project.config.assets) {
    roots.add(posix.normalize(`${project.config.assets}/shaders`));
  }
  const entryDir = relative(project.root, dirname(project.entry)).replaceAll("\\", "/");
  if (entryDir && !entryDir.startsWith("..") && entryDir !== ".") {
    roots.add(posix.normalize(`${entryDir}/shaders`));
  }
  return [...roots].sort(compareKeys);
}

/** True when `relFile` is a project-relative `.shader.wgsl` path under one of the managed shader roots. */
export function isManagedShaderFile(project: Project, relFile: string): boolean {
  const normalized = posix.normalize(relFile.replaceAll("\\", "/"));
  if (!normalized.endsWith(SHADER_EXTENSION)) return false;
  return shaderSourceRoots(project).some((root) => normalized.startsWith(`${root}/`));
}

/**
 * Discovers all `.shader.wgsl` files in managed shader directories, enforcing strict project-root
 * containment and rejecting any symlinks or path traversal.
 */
export function discoverProjectShaders(project: Project): readonly string[] {
  const found: string[] = [];
  const seenReal = new Set<string>();

  for (const relRoot of shaderSourceRoots(project)) {
    const rawRoot = resolve(project.root, relRoot);
    const rootLstat = lstatSync(rawRoot, { throwIfNoEntry: false });
    if (!rootLstat) continue;

    const safeRoot = resolveInsideProject(project, relRoot, "shaders");
    if (!statSync(safeRoot).isDirectory()) {
      throw new ShaderDiscoveryError(
        relRoot,
        "shader directory path exists but is not a directory",
      );
    }

    const walk = (relDir: string, absDir: string) => {
      const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
        compareKeys(a.name, b.name),
      );
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const relPath = `${relDir}/${entry.name}`;
        if (entry.isSymbolicLink()) {
          resolveInsideProject(project, relPath, "shaders");
          throw new ShaderDiscoveryError(
            relPath,
            `managed shader path "${relPath}" cannot be a symlink`,
          );
        }
        const safeAbs = resolveInsideProject(project, relPath, "shaders");
        if (entry.isDirectory()) {
          walk(relPath, safeAbs);
          continue;
        }
        if (entry.isFile() && entry.name.endsWith(SHADER_EXTENSION)) {
          const real = realpathSync(safeAbs);
          if (!seenReal.has(real)) {
            seenReal.add(real);
            found.push(relPath);
          }
        }
      }
    };

    walk(relRoot, safeRoot);
  }

  return found.sort(compareKeys);
}

/** Compiles a single unified `.shader.wgsl` source string into GLSL ES 3.00, WGSL, layout metadata, and line maps. */
export function compileShaderSource(source: string, file: string): CompiledShader {
  const { tokens, lineComments } = tokenizeWgsl(source, file);
  const commentDirs = parseCommentDirectives(lineComments, file);
  const parser = new ShaderParser(tokens, file);
  const program = parser.parseProgram();

  const name =
    program.explicitName?.value ??
    commentDirs.explicitName?.value ??
    deriveShaderNameFromFile(file);
  const nameLine = program.explicitName?.line ?? commentDirs.explicitName?.line ?? 1;
  validateShaderName(name, file, nameLine);

  const uniformsMap: Record<string, UniformType> = {};
  const uniformLines: Record<string, number> = {};
  for (const decl of [...commentDirs.uniforms, ...program.uniforms]) {
    if (Object.hasOwn(uniformsMap, decl.name)) {
      throw new ShaderCompileError(
        file,
        decl.line,
        `duplicate uniform "${decl.name}"`,
        decl.column,
      );
    }
    uniformsMap[decl.name] = decl.type;
    uniformLines[decl.name] = decl.line;
  }

  const std140 = computeStd140Layout(uniformsMap, file, uniformLines);
  const uParams = computePackedParamLayout(uniformsMap, file, uniformLines, name);
  const checker = new ShaderChecker(file, uniformsMap, program.consts, program.functions);

  const glsl = emitTargetCode(
    "glsl",
    file,
    program.consts,
    program.functions,
    checker.fns,
    checker.reachableFunctions,
  );
  const wgsl = emitTargetCode(
    "wgsl",
    file,
    program.consts,
    program.functions,
    checker.fns,
    checker.reachableFunctions,
  );

  const sourceHash = new Bun.CryptoHasher("sha256")
    .update(SHADER_CACHE_VERSION)
    .update("\0")
    .update(file)
    .update("\0")
    .update(source)
    .digest("hex");

  return {
    name,
    exportName: toShaderExportName(name),
    sourceFile: file,
    sourceHash,
    uniforms: uniformsMap,
    uniformLines,
    std140,
    uParams,
    builtins: checker.usedBuiltins,
    fragment: glsl.code,
    wgsl: wgsl.code,
    fragmentChunks: glsl.chunks,
    wgslChunks: wgsl.chunks,
  };
}

function isValidCachedShader(
  raw: unknown,
  file: string,
  expectedHash: string,
): raw is CompiledShader {
  if (!isPlainRecord(raw)) return false;
  const candidate = raw as Partial<CompiledShader> & { readonly version?: unknown };
  if (
    candidate.version !== SHADER_CACHE_VERSION ||
    candidate.sourceFile !== file ||
    candidate.sourceHash !== expectedHash ||
    typeof candidate.name !== "string" ||
    typeof candidate.exportName !== "string" ||
    typeof candidate.fragment !== "string" ||
    typeof candidate.wgsl !== "string" ||
    !Array.isArray(candidate.fragmentChunks) ||
    !Array.isArray(candidate.wgslChunks) ||
    !isPlainRecord(candidate.std140) ||
    !isPlainRecord(candidate.uParams) ||
    !Array.isArray(candidate.uParams.slots) ||
    typeof candidate.uParams.floatCount !== "number" ||
    typeof candidate.uParams.byteSize !== "number" ||
    typeof candidate.uParams.vec4Count !== "number" ||
    typeof candidate.uParams.uniformVectors !== "number" ||
    !isPlainRecord(candidate.builtins) ||
    !isPlainRecord(candidate.uniforms) ||
    !isPlainRecord(candidate.uniformLines)
  ) {
    return false;
  }
  for (const line of Object.values(candidate.uniformLines)) {
    if (typeof line !== "number" || !Number.isInteger(line)) return false;
  }
  return true;
}

function readCachedShader(
  cacheFile: string,
  file: string,
  expectedHash: string,
): CompiledShader | undefined {
  if (!existsSync(cacheFile)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(cacheFile, "utf8"));
    return isValidCachedShader(parsed, file, expectedHash) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function writeCachedShader(cacheFile: string, shader: CompiledShader): void {
  const dir = dirname(cacheFile);
  mkdirSync(dir, { recursive: true });
  const tmpFile = join(dir, `.tmp-${process.pid}-${crypto.randomUUID()}.json`);
  writeFileSync(tmpFile, JSON.stringify({ version: SHADER_CACHE_VERSION, ...shader }), "utf8");
  renameSync(tmpFile, cacheFile);
}

/**
 * Resolves, reads, validates, and compiles a single project-relative `.shader.wgsl` file
 * with strict project-root containment (rejecting `..` traversal and symlinks).
 */
export function compileShaderFile(
  project: Project,
  relFile: string,
  options: CompileProjectShadersOptions = {},
): { readonly shader: CompiledShader; readonly cacheHit: boolean } {
  const absFile = resolveInsideProject(project, relFile, "shaders");
  const bytes = new Uint8Array(readFileSync(absFile));
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (cause) {
    throw new ShaderCompileError(
      relFile,
      1,
      `failed to decode UTF-8 shader source: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  const useCache = options.cache !== false;
  const expectedHash = new Bun.CryptoHasher("sha256")
    .update(SHADER_CACHE_VERSION)
    .update("\0")
    .update(relFile)
    .update("\0")
    .update(source)
    .digest("hex");

  const cacheFile = join(project.root, ".takten/cache/shaders", `${expectedHash}.json`);
  const cached = useCache ? readCachedShader(cacheFile, relFile, expectedHash) : undefined;
  if (cached) {
    return { shader: cached, cacheHit: true };
  }
  const shader = compileShaderSource(source, relFile);
  if (useCache) writeCachedShader(cacheFile, shader);
  return { shader, cacheHit: false };
}

/**
 * Discovers, validates, and AOT-compiles all project `.shader.wgsl` files into `.takten/shaders.gen.ts`
 * with content-hash incremental caching in `.takten/cache/shaders/`.
 * Returns `undefined` when the project has zero `.shader.wgsl` files (zero `.takten/` pollution).
 */
export function compileProjectShaders(
  project: Project,
  options: CompileProjectShadersOptions = {},
): CompiledProjectShaders | undefined {
  const files = discoverProjectShaders(project);
  if (files.length === 0) return undefined;

  const compiled: CompiledShader[] = [];
  const byName = new Map<string, string>();
  const byExport = new Map<string, string>();
  let cacheHits = 0;
  let compiledCount = 0;

  for (const relFile of files) {
    const { shader: unit, cacheHit } = compileShaderFile(project, relFile, options);
    if (cacheHit) cacheHits += 1;
    else compiledCount += 1;

    const prevNameFile = byName.get(unit.name);
    if (prevNameFile !== undefined) {
      throw new ShaderCompileError(
        relFile,
        1,
        `duplicate shader name "${unit.name}" (already defined in "${prevNameFile}")`,
      );
    }
    byName.set(unit.name, relFile);

    const prevExportFile = byExport.get(unit.exportName);
    if (prevExportFile !== undefined) {
      throw new ShaderCompileError(
        relFile,
        1,
        `shader "${unit.name}" collides on export identifier "${unit.exportName}" with "${prevExportFile}"`,
      );
    }
    byExport.set(unit.exportName, relFile);

    compiled.push(unit);
  }

  const { code, chunks } = renderShadersModule(compiled);
  return {
    shaders: compiled,
    code,
    chunks,
    cacheHits,
    compiledCount,
  };
}
