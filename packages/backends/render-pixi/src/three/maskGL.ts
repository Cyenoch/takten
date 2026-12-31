import {
  BasicDepthPacking,
  MeshDepthMaterial,
  MeshDistanceMaterial,
  type Material,
  type WebGLProgramParametersWithUniforms,
} from "three";

// SwiftShader can interpolate a constant alpha one ulp below the cutoff.
// A signed power of two interpolates like 1.0 scaled by its exponent.
// Dividing each term by that same interpolated 1.0 cancels the error.
// Each term removes at least two thirds of a normal value. The small
// residual and the three terms still interpolate across gradients and morphs.
export function interpolateMaskAlphaGL(
  shader: WebGLProgramParametersWithUniforms,
  color: "vColor" | "tkTint",
) {
  if (!shader.vertexAlphas || !shader.alphaTest) return;
  shader.vertexShader =
    `varying vec4 tkAlphaBasis;
    float tkAlphaTerm(inout float alpha) {
      // Round the mantissa into the exponent and keep the sign.
      float power = uintBitsToFloat((floatBitsToUint(alpha) + 0x00400000u) & 0xff800000u);
      alpha -= power;
      return power;
    }
    ` +
    shader.vertexShader.replace(
      "#include <project_vertex>",
      `tkAlphaBasis.x = tkAlphaTerm(${color}.a);
      tkAlphaBasis.y = tkAlphaTerm(${color}.a);
      tkAlphaBasis.z = tkAlphaTerm(${color}.a);
      tkAlphaBasis.w = 1.0;
      $&`,
    );
  shader.fragmentShader =
    `precision highp float;
    varying vec4 tkAlphaBasis;
    float tkMaskAlpha(float residual) {
      vec4 terms = vec4(tkAlphaBasis.xyz, residual) / tkAlphaBasis.w;
      return terms.x + terms.y + terms.z + terms.w;
    }
    ` +
    shader.fragmentShader.replace(
      "#include <color_fragment>",
      "diffuseColor *= vec4(vColor.rgb, tkMaskAlpha(vColor.a));",
    );
}

/** Use the same coverage in color, geometry, picking and shadow passes. */
export function installMaskGL(material: Material) {
  const compile = material.onBeforeCompile;
  const key = material.customProgramCacheKey() + "/mask";
  material.customProgramCacheKey = () => key;
  material.onBeforeCompile = function (shader, renderer) {
    compile.call(this, shader, renderer);
    interpolateMaskAlphaGL(shader, "vColor");
    // r188 refreshes the common opacity uniform on both kinds of shadow
    // material. Only the basic depth shader already declares it.
    const declare =
      material instanceof MeshDistanceMaterial ||
      (material instanceof MeshDepthMaterial && material.depthPacking !== BasicDepthPacking);
    // Map and COLOR_0 multiply first. The nonnegative bound keeps the driver
    // from reassociating opacity into their product at a one-ulp cutoff.
    shader.fragmentShader =
      (declare ? "precision highp float;\nuniform float opacity;\n" : "") +
      shader.fragmentShader
        .replace("vec4( diffuse, opacity )", "vec4( diffuse, 1.0 )")
        .replace("diffuseColor.a = opacity;", "")
        .replace(
          "#include <alphamap_fragment>",
          "diffuseColor.a = max(diffuseColor.a, 0.0) * opacity;\n$&",
        );
  };
}
