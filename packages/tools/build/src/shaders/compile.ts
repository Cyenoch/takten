import type { UniformType } from "@takten/render";
import { ShaderChecker, SURFACE_INPUTS } from "./check";
import { emitTargetCode } from "./emit";
import { tokenizeWgsl } from "./lex";
import { parseCommentDirectives, ShaderParser } from "./parse";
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

/** Compiles a single unified `.shader.wgsl` source string into GLSL ES 3.00, WGSL, layout metadata, and line maps. */
export function compileShaderProgram(
  source: string,
  file: string,
  sourceHash: string,
  nodeLocations?: ReadonlyMap<number, string>,
): CompiledShader {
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
  const declarations = [...commentDirs.uniforms, ...program.uniforms];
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
      commentDirs.target !== "planar" &&
      (Object.hasOwn(SURFACE_INPUTS, decl.name) ||
        spatialUniforms.has(decl.name) ||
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
    if (commentDirs.target !== "planar" && typeof decl.type !== "string") {
      throw new ShaderCompileError(
        file,
        decl.line,
        `spatial input "${decl.name}" must be a scalar or vector`,
        decl.column,
      );
    }
    // Spatial ShaderMaterial uniforms are separate declarations, not packed uParams.
    if (commentDirs.target !== "planar" && index >= MAX_SHADER_UNIFORM_VECTORS) {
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
    const checker = new ShaderChecker(
      file,
      uniformsMap,
      program.consts,
      program.functions,
      isSpatial,
    );
    const spatial = checker.spatialInputs;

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
      ...(spatial && { spatial }),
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
  return variant(name, commentDirs.target === "spatial");
}
