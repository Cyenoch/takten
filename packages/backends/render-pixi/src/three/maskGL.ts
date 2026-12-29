import { BasicDepthPacking, MeshDepthMaterial, MeshDistanceMaterial, type Material } from "three";

/** Use the same coverage in color, geometry, picking and shadow passes. */
export function installMaskGL(material: Material) {
  const compile = material.onBeforeCompile;
  const key = material.customProgramCacheKey() + "/mask";
  material.customProgramCacheKey = () => key;
  material.onBeforeCompile = function (shader, renderer) {
    compile.call(this, shader, renderer);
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
