import type { DetailView } from "./surfaceDetail";

/** A layer pair is read once per active projection. The result columns hold color,
 * world normal and (roughness, AO). Never promote a page excluded by the brush. */
export function splatShader(gl: boolean, finish: DetailView) {
  const { count } = finish.terrain!;
  const { detailMap, detailNormalMap } = finish.images;
  const hex = finish.tiling.x > 0;
  const v2 = gl ? "vec2" : "vec2f";
  const v3 = gl ? "vec3" : "vec3f";
  const v4 = gl ? "vec4" : "vec4f";
  const m3 = gl ? "mat3" : "mat3x3f";
  const scalar = gl ? "float" : "let";
  const variable = gl ? "float" : "var";
  const loop = gl ? `int i=0; i<${count}; ++i` : `var i=0; i<${count}; i++`;
  const weight =
    count > 4
      ? gl
        ? "(i < 4 ? first[i] : last[i-4])"
        : "select(first[i%4], last[i%4], i >= 4)"
      : "first[i]";
  const pair = (id: string) => (gl ? id : `${id}, ${id}Sampler`);
  const sample = (image: string, normal: boolean) =>
    `tkLayer(${pair(image)}, i, p, dx, dy, ${hex ? "tiles, " : ""}${normal})`;
  const detail = (image: string, normal: boolean) =>
    `tkRead(${pair(image)}, p*tiling.w, dx*tiling.w, dy*tiling.w, ${hex ? "tiles, " : ""}${normal})`;
  const textures = [
    "layers",
    "albedoLayers",
    ...(detailMap ? ["detailMap"] : []),
    ...(detailNormalMap ? ["detailNormalMap"] : []),
  ];
  const args = textures
    .map((name, i) =>
      gl
        ? `highp sampler2D${i < 2 ? "Array" : ""} ${name}`
        : `${name}:texture_2d${i < 2 ? "_array" : ""}<f32>, ${name}Sampler:sampler`,
    )
    .join(", ");
  const header = gl
    ? `mat3 tkProject(${args}, vec2 p, vec2 dx, vec2 dy, vec4 first, vec4 last, vec4 ground, vec4 tiling, float fade)`
    : `fn tkProject(${args}, p:vec2f, dx:vec2f, dy:vec2f, first:vec4f, last:vec4f, ground:vec4f, tiling:vec4f, fade:f32) -> mat3x3f`;
  const project = (axis: string, basis: string, sign: string) => {
    const uv = (p: string) => `${p}.${basis} * ${v2}(1.0, ${sign})`;
    const name = "tile" + axis;
    const whiteout =
      axis === "x"
        ? `${v3}(n.x * ${name}[1].z, n.y + ${name}[1].x, n.z + ${name}[1].y * sx)`
        : axis === "y"
          ? `${v3}(n.x + ${name}[1].x, n.y * ${name}[1].z, n.z - ${name}[1].y * sy)`
          : `${v3}(n.x + ${name}[1].x, n.y + ${name}[1].y * sz, n.z * ${name}[1].z)`;
    return `if (axes.${axis} > 0.0) {
      ${gl ? m3 : "let"} ${name} = tkProject(${textures.map(pair).join(", ")}, ${uv("p")}, ${uv("dpX")}, ${uv("dpY")}, first, last, ground, tiling, fade);
      pigment += ${name}[0] * axes.${axis};
      blendedNormal += ${whiteout} * axes.${axis};
      finishData += ${name}[2].xy * axes.${axis};
    }`;
  };
  const load = (tex: string) =>
    gl
      ? `textureGrad(${tex}, maskUV, maskDx, maskDy)`
      : `textureSampleGrad(${pair(tex)}, maskUV, maskDx, maskDy)`;
  return {
    helpers: `
${header} {
  ${hex ? `${gl ? "mat4" : "let"} tiles = tkTiles(p, tiling);` : ""}
  ${gl ? `vec4 pigments[${count}]; vec4 finishes[${count}];` : `var pigments:array<vec4f, ${count}>; var finishes:array<vec4f, ${count}>;`}
  ${variable} peak = -1.0;
  for (${loop}) {
    ${scalar} weight = ${weight};
    if (weight <= 0.0) { continue; }
    ${gl ? v4 : "let"} color = ${sample("albedoLayers", false)};
    ${scalar} height = color.a + weight;
    pigments[i] = ${v4}(color.rgb, height);
    finishes[i] = ${sample("layers", true)};
    peak = max(peak, height);
  }
  ${gl ? v3 : "var"} rgb = ${v3}(0.0);
  ${gl ? v4 : "var"} properties = ${v4}(0.0);
  ${variable} total = 0.0;
  for (${loop}) {
    ${scalar} weight = ${weight};
    if (weight <= 0.0) { continue; }
    ${scalar} w = max(pigments[i].a - peak + ground.z, 0.0) * min(1.0, weight / ground.z);
    rgb += pigments[i].rgb * w;
    properties += finishes[i] * w;
    total += w;
  }
  rgb /= max(total, 1e-12);
  properties /= max(total, 1e-12);
  ${gl ? v2 : "var"} slopes = properties.xy * ground.y;
  ${detailMap ? `rgb *= mix(${v3}(1.0), ${detail("detailMap", false)}.rgb * 2.0, fade);` : ""}
  ${detailNormalMap ? `slopes += ${detail("detailNormalMap", true)}.xy * fade;` : ""}
  ${scalar} up = sqrt(max(1.0 - dot(slopes, slopes), 0.0001));
  return ${m3}(rgb, normalize(${v3}(slopes, up)), ${v3}(properties.zw, 0.0));
}`,
    body: `
  ${gl ? v2 : "let"} maskUV = ${finish.terrain!.width ? `local.xz / project.xy + ${v2}(0.5)` : "uv"};
  ${gl ? v2 : "let"} maskDx = ${gl ? "dFdx" : "dpdx"}(maskUV);
  ${gl ? v2 : "let"} maskDy = ${gl ? "dFdy" : "dpdy"}(maskUV);
  ${gl ? v4 : "var"} first = ${load("splatMap")};
  ${gl ? v4 : "let"} last = ${count > 4 ? load("splatMap2") : `${v4}(0.0)`};
  if (dot(first + last, ${v4}(1.0)) <= 0.000001) { first.x = 1.0; }
  ${gl ? v3 : "let"} p = world * (max(tiling.x, 1.0 - step(0.0000001, tiling.x)) / ground.x);
  ${gl ? v3 : "let"} dpX = ${gl ? "dFdx" : "dpdx"}(p);
  ${gl ? v3 : "let"} dpY = ${gl ? "dFdy" : "dpdy"}(p);
  ${gl ? v3 : "let"} n = transpose(view) * geometric;
  ${gl ? v3 : "let"} raw = pow(abs(n), ${v3}(project.w));
  ${scalar} cliff = smoothstep(project.z, project.z + 0.15, 1.0 - n.y);
  ${gl ? v3 : "let"} axes = mix(${v3}(0.0,1.0,0.0), raw / dot(raw, ${v3}(1.0)), cliff);
  ${scalar} sx = step(0.0, n.x) * 2.0 - 1.0;
  ${scalar} sy = step(0.0, n.y) * 2.0 - 1.0;
  ${scalar} sz = step(0.0, n.z) * 2.0 - 1.0;
  ${gl ? v3 : "var"} pigment = ${v3}(0.0);
  ${gl ? v3 : "var"} blendedNormal = ${v3}(0.0);
  ${gl ? v2 : "var"} finishData = ${v2}(0.0);
  ${project("x", "yz", "sx")}
  ${project("y", "xz", "-sy")}
  ${project("z", "xy", "sz")}
  base = ${v4}(base.rgb * mix(${v3}(1.0), pigment, ground.w), base.a);
  mapped = normalize(mix(geometric, view * blendedNormal, ground.w));
  factors = ${v3}(mix(factors.x, finishData.x, ground.w), factors.y, factors.z * mix(1.0, finishData.y, ground.w));`,
  };
}
