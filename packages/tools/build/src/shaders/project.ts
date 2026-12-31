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
import { dirname, join, relative, resolve } from "node:path";
import { readVfx, VFX_SUFFIX, type VfxDoc } from "@takten/animation/vfx";
import type { ShaderDef, SurfaceProgram } from "@takten/render";
import { isPlainRecord, type Project } from "@takten/tools-host";

import { scanAssets } from "../assets";
import { compileMaterial, materialSources } from "./materials";
import { shaderSourceRoots } from "./files";
import { resolveInsideProject } from "../i18n";
import { renderShadersModule } from "./emit";
import { compileShaderProgram } from "./compile";
import {
  compareKeys,
  SHADER_CACHE_VERSION,
  SHADER_EXTENSION,
  ShaderCompileError,
  ShaderDiscoveryError,
  type CompiledProjectShaders,
  type CompiledShader,
  type CompileProjectShadersOptions,
} from "./types";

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

export function compileShaderSource(source: string, file: string): CompiledShader {
  const sourceHash = new Bun.CryptoHasher("sha256")
    .update(SHADER_CACHE_VERSION)
    .update("\0")
    .update(file)
    .update("\0")
    .update(source)
    .digest("hex");

  return compileShaderProgram(source, file, sourceHash);
}

/** Prepare an in-memory material edit with the same checker and emitters as a project build. */
export function compileSpatialShaderSource(source: string, file: string): SurfaceProgram {
  const unit = compileShaderSource(source, file);
  const compiled = unit.surface ?? unit;
  if (!compiled.spatial || !compiled.lighting || !compiled.reads)
    throw new ShaderCompileError(
      file,
      1,
      "expected // @spatial opaque, // @spatial pbr, // @spatial shore, // @spatial terrain or // @material",
    );
  const { name, sourceFile, sourceHash, uniforms, spatial, fragment, wgsl } = compiled;
  return {
    name,
    sourceFile,
    sourceHash,
    uniforms,
    spatial,
    fragment,
    wgsl,
    lighting: compiled.lighting,
    channels: compiled.channels,
    reads: compiled.reads,
  };
}

/** Prepare the planar variant of an authored shader or shared surface for live preview. */
export function compilePlanarShaderSource(source: string, file: string): ShaderDef {
  const { name, uniforms, fragment, wgsl, spatial, builtins, post } = compileShaderSource(
    source,
    file,
  );
  if (spatial) throw new ShaderCompileError(file, 1, "expected a planar shader or // @material");
  return {
    name,
    uniforms,
    fragment,
    wgsl,
    ...(builtins.map && { requiresMap: true }),
    ...(post && { post, sourceFile: file }),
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

function readMaterialData(path: string, file: string): unknown {
  const text = readFileSync(path, "utf8");
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new ShaderDiscoveryError(file, error.message);
  }
}

/** Graphs are ordinary composition assets and remain available to the game loader. */
export function discoverMaterialGraphs(project: Project, assets = scanAssets(project)) {
  const documents = new Map<string, VfxDoc>();
  for (const asset of assets) {
    if (!asset.path.endsWith(VFX_SUFFIX)) continue;
    const file = relative(project.root, asset.file).replaceAll("\\", "/");
    const raw = readMaterialData(asset.file, file);
    if (!isPlainRecord(raw) || !isPlainRecord(raw.definitions)) continue;
    if (Object.values(raw.definitions).some((g) => isPlainRecord(g) && Object.hasOwn(g, "shader")))
      documents.set(file, readVfx(raw, file));
  }
  return documents;
}

/** Compile project shaders and material graphs to one checked set of exports. */
export function compileProjectShaders(
  project: Project,
  options: CompileProjectShadersOptions = {},
): CompiledProjectShaders | undefined {
  const files = discoverProjectShaders(project);
  const assets = scanAssets(project);
  const graphs = discoverMaterialGraphs(project, assets);
  if (files.length === 0 && !graphs.size) return undefined;

  const compiled: CompiledShader[] = [];
  const byName = new Map<string, string>();
  const byExport = new Map<string, string>();
  let cacheHits = 0;
  let compiledCount = 0;

  function add(shader: CompiledShader, relFile: string) {
    for (const unit of shader.surface ? [shader, shader.surface] : [shader]) {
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
  }

  for (const relFile of files) {
    const { shader, cacheHit } = compileShaderFile(project, relFile, options);
    if (cacheHit) cacheHits += 1;
    else compiledCount += 1;

    add(shader, relFile);
  }
  if (graphs.size) {
    const resources = new Map(assets.map((asset) => [asset.path, asset.file]));
    for (const [file, doc] of graphs) {
      const sources = materialSources(doc, file);
      let request = sources.next();
      while (!request.done) {
        const path = resources.get(request.value);
        if (!path) throw new ShaderCompileError(file, 1, "missing dependency " + request.value);
        request = sources.next(readMaterialData(path, request.value));
      }
      for (const material of request.value) {
        const hash = new Bun.CryptoHasher("sha256").update(material.identity).digest("hex");
        add(compileMaterial(material, file, hash), file);
        compiledCount++;
      }
    }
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
