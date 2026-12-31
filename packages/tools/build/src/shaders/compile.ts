import type { UniformType } from "@takten/render";
import { ShaderChecker, SPATIAL_BUILTINS, SURFACE_INPUTS } from "./check";
import { emitTargetCode } from "./emit";
import { tokenizeWgsl } from "./lex";
import { parseCommentDirectives, ShaderParser } from "./parse";
import { shoreLibrary } from "./shore";
import { terrainLibrary } from "./terrain";
import {
  computePackedParamLayout,
  computeStd140Layout,
  deriveShaderNameFromFile,
  MAX_SHADER_UNIFORM_VECTORS,
  toShaderExportName,
  validateShaderName,
  ShaderCompileError,
  type CompiledShader,
} from "./types";

// Three's ShaderMaterial prefix declares these in the linked vertex or fragment stage.
const spatialUniforms = new Set([
  "modelMatrix",
  "modelViewMatrix",
  "projectionMatrix",
  "viewMatrix",
  "normalMatrix",
  "cameraPosition",
  "isOrthographic",
]);

// MeshStandardMaterial binds these names in the same fragment stage as the lit entry.
const standardUniforms = new Set([
  "diffuse",
  "emissive",
  "roughness",
  "metalness",
  "opacity",
  "alphaTest",
  "normalMap",
  "normalScale",
  "emissiveMap",
  "roughnessMap",
  "metalnessMap",
  "aoMap",
  "aoMapIntensity",
  "lightMap",
  "lightMapIntensity",
  "envMap",
  "envMapIntensity",
  "envMapRotation",
  "receiveShadow",
]);

/** Compiles a single unified `.shader.wgsl` source string into GLSL ES 3.00, WGSL, layout metadata, and line maps. */
export function compileShaderProgram(
  source: string,
  file: string,
  sourceHash: string,
  nodeLocations?: ReadonlyMap<number, string>,
): CompiledShader {
  const { tokens, lineComments } = tokenizeWgsl(source, file);
  const commentDirs = parseCommentDirectives(lineComments, file);
  const { library } = commentDirs;
  const scenePost = commentDirs.post === "scene";
  // Map library diagnostics to the directive and retain the original lines for user code.
  let programTokens = tokens;
  if (library) {
    const text = library.name === "shore" ? shoreLibrary : terrainLibrary;
    const extra = tokenizeWgsl(text, file).tokens.map((token) => ({
      ...token,
      line: library.line,
    }));
    programTokens = [...tokens.slice(0, -1), ...extra];
  }
  const parser = new ShaderParser(programTokens, file);
  const program = parser.parseProgram();

  const name =
    program.explicitName?.value ??
    commentDirs.explicitName?.value ??
    deriveShaderNameFromFile(file);
  const nameLine = program.explicitName?.line ?? commentDirs.explicitName?.line ?? 1;
  validateShaderName(name, file, nameLine);

  const uniformsMap: Record<string, UniformType> = {};
  const uniformLines: Record<string, number> = {};
  const declarations = [...commentDirs.uniforms, ...program.uniforms];
  if (library?.name === "terrain" && declarations.length !== 1)
    throw new ShaderCompileError(
      file,
      library.line,
      "terrain settings come from TerrainSurface3D, remove additional uniforms",
    );
  for (const [index, decl] of declarations.entries()) {
    if (Object.hasOwn(uniformsMap, decl.name)) {
      throw new ShaderCompileError(
        file,
        decl.line,
        `duplicate uniform "${decl.name}"`,
        decl.column,
      );
    }
    if (
      (commentDirs.target !== "planar" || scenePost) &&
      (Object.hasOwn(SURFACE_INPUTS, decl.name) ||
        SPATIAL_BUILTINS.has(decl.name) ||
        spatialUniforms.has(decl.name) ||
        (commentDirs.target === "pbr" && standardUniforms.has(decl.name)) ||
        decl.name.startsWith("tk") ||
        decl.name === "taktenSurface")
    ) {
      throw new ShaderCompileError(
        file,
        decl.line,
        `reserved spatial input "${decl.name}"`,
        decl.column,
      );
    }
    if ((commentDirs.target !== "planar" || scenePost) && typeof decl.type !== "string") {
      throw new ShaderCompileError(
        file,
        decl.line,
        `spatial input "${decl.name}" must be a scalar or vector`,
        decl.column,
      );
    }
    // Spatial ShaderMaterial uniforms are separate declarations, not packed uParams.
    if ((commentDirs.target !== "planar" || scenePost) && index >= MAX_SHADER_UNIFORM_VECTORS) {
      throw new ShaderCompileError(
        file,
        decl.line,
        `spatial input "${decl.name}" exceeds ${MAX_SHADER_UNIFORM_VECTORS} uniform vectors`,
        decl.column,
      );
    }
    uniformsMap[decl.name] = decl.type;
    uniformLines[decl.name] = decl.line;
  }

  const std140 = computeStd140Layout(uniformsMap, file, uniformLines);
  const uParams = computePackedParamLayout(uniformsMap, file, uniformLines, name);
  function variant(name: string, isSpatial: boolean): CompiledShader {
    const pbr = commentDirs.target === "pbr";
    const channels = (["tangentNormal", "materialFactors", "emission"] as const).filter(
      (name) => pbr && program.functions.some((fn) => fn.name === name),
    );
    const checker = new ShaderChecker(
      file,
      uniformsMap,
      program.consts,
      program.functions,
      isSpatial,
      channels,
      commentDirs.post,
    );
    const spatial = checker.spatialInputs;
    const post = checker.postInputs;
    if (spatial && pbr) {
      if (spatial.tint)
        throw new ShaderCompileError(file, 1, "surfaceTint requires an unlit surface");
      if (spatial.color || spatial.depth)
        throw new ShaderCompileError(
          file,
          1,
          "opaque PBR surface cannot read its own " + (spatial.color ? "opaqueColor" : "depth"),
        );
      spatial.normal = true;
    }
    const reads = (["map", "detail", "layers", "normal", "opaqueColor", "depth"] as const).filter(
      (input) => spatial?.[input === "opaqueColor" ? "color" : input],
    );

    const glsl = emitTargetCode(
      "glsl",
      file,
      program.consts,
      program.functions,
      checker.fns,
      checker.reachableFunctions,
      spatial,
      uniformsMap,
      nodeLocations,
      pbr ? channels : undefined,
      post,
      checker.usedBuiltins.map,
    );
    const wgsl = emitTargetCode(
      "wgsl",
      file,
      program.consts,
      program.functions,
      checker.fns,
      checker.reachableFunctions,
      spatial,
      uniformsMap,
      nodeLocations,
      pbr ? channels : undefined,
      post,
      checker.usedBuiltins.map,
    );

    return {
      name,
      exportName: toShaderExportName(name),
      sourceFile: file,
      sourceHash,
      uniforms: uniformsMap,
      uniformLines,
      std140,
      uParams,
      ...(spatial && { spatial, lighting: pbr ? "pbr" : "unlit", reads, channels }),
      ...(post && { post }),
      builtins: checker.usedBuiltins,
      fragment: glsl.code,
      wgsl: wgsl.code,
      fragmentChunks: glsl.chunks,
      wgslChunks: wgsl.chunks,
    };
  }

  if (commentDirs.target === "shared") {
    const planar = variant(name, false);
    return { ...planar, surface: variant(name + "-spatial", true) };
  }
  return variant(name, commentDirs.target !== "planar");
}
