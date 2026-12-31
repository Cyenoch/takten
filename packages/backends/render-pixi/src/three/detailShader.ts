import { MeshStandardMaterial, Vector4, type MeshBasicMaterial, type Texture } from "three";
import type { DetailView } from "./surfaceDetail";
import { deblockShader, type Deblock } from "./deblock";
import { parallaxShader, sampleShader, tilingShader } from "./detailSampling";
import { splatShader } from "./splatShader";

export function remapsPaint(finish?: DetailView) {
  return !!finish && !finish.terrain && (finish.tiling.x > 0 || !!finish.images.heightMap);
}

export function detailShader(
  gl: boolean,
  material: MeshBasicMaterial | MeshStandardMaterial,
  finish: DetailView,
  deblock?: Deblock,
) {
  const { tiling, settings, images, terrain, sun } = finish;
  const hex = tiling.x > 0;
  const march = !!images.heightMap;
  const lit = material instanceof MeshStandardMaterial || "isMeshStandardNodeMaterial" in material;
  const maps: Record<string, Texture> = {};
  if (material.map && remapsPaint(finish)) maps.paint = material.map;
  if (lit && !terrain && (hex || march || images.detailNormalMap)) {
    const standard = material as MeshStandardMaterial;
    if (standard.normalMap) maps.normals = standard.normalMap;
    if (standard.roughnessMap) maps.rough = standard.roughnessMap;
    if (standard.metalnessMap) maps.metal = standard.metalnessMap;
    if (standard.aoMap) maps.occlusion = standard.aoMap;
  }
  Object.assign(maps, images);
  const sampling =
    material.map ??
    (lit ? (material as MeshStandardMaterial).normalMap : undefined) ??
    maps.heightMap ??
    maps.rough ??
    maps.metal ??
    maps.occlusion;
  const filter = maps.paint && deblock;
  const associate = !!material.userData.tkAssociateMap;
  const paint = maps.paint && (filter || associate);
  const vectors: Record<string, Vector4> = { tiling, settings };
  if (filter) {
    vectors.grid = filter.grid;
    vectors.inspect = filter.inspection;
  }
  if (terrain) {
    const { data, width, depth } = terrain;
    vectors.ground = new Vector4(data.tileSize, data.relief, data.blendWidth, data.strength);
    vectors.project = new Vector4(
      width,
      depth,
      data.triplanarSlopeThreshold,
      data.triplanarSharpness,
    );
  }
  const input = [
    "uv",
    "point",
    "geometric",
    "eye",
    "sun",
    "view",
    "world",
    "local",
    ...(filter ? ["pixel"] : []),
    ...Object.keys(vectors),
    ...Object.keys(maps),
  ];
  const params = input.map((name) => {
    if (name === "pixel") return gl ? "float pixel" : "pixel:f32";
    if (maps[name]) {
      const array = name === "layers" || name === "albedoLayers";
      return gl
        ? `highp sampler2D${array ? "Array" : ""} ${name}`
        : `${name}:texture_2d${array ? "_array" : ""}<f32>, ${name}Sampler:sampler`;
    }
    const type =
      name === "uv" ? "vec2" : name === "view" ? "mat3" : vectors[name] ? "vec4" : "vec3";
    return gl ? type + " " + name : name + ":" + (type === "mat3" ? "mat3x3f" : type + "f");
  });
  const v2 = gl ? "vec2" : "vec2f";
  const v3 = gl ? "vec3" : "vec3f";
  const v4 = gl ? "vec4" : "vec4f";
  const m3 = gl ? "mat3" : "mat3x3f";
  const m4 = gl ? "mat4" : "mat4x4f";
  const scalar = gl ? "float" : "let";
  const dx = gl ? "dFdx" : "dpdx";
  const dy = gl ? "dFdy" : "dpdy";
  const read = (name: string, normal: boolean, detail = false) => {
    const scale = detail ? " * tiling.w" : "";
    if (paint && name === "paint")
      return `tkPaint(paint, ${gl ? "" : "paintSampler, "}p, dx, dy${hex ? ", tiles" : ""}${filter ? ", grid, inspect, pixel" : ""})`;
    return `tkRead(${name}, ${gl ? "" : name + "Sampler, "}p${scale}, dx${scale}, dy${scale}, ${hex ? "tiles, " : ""}${normal})`;
  };
  const splat = terrain && splatShader(gl, finish);
  const frame = !terrain && (march || maps.normals || images.detailNormalMap);
  const helpers = [
    hex ? tilingShader(gl) : "",
    filter ? deblockShader(gl ? "glsl" : "wgsl", filter.map) : "",
    paint ? sampleShader(gl, hex, { filter: !!filter, associate }) : "",
    !terrain || images.detailMap || images.detailNormalMap ? sampleShader(gl, hex, "tkRead") : "",
    terrain ? sampleShader(gl, hex, "tkLayer") : "",
    march ? parallaxShader(gl, hex, finish.tier, !!sun) : "",
    splat?.helpers ?? "",
  ].join("\n");
  const body = `
  ${gl ? v4 : "var"} base = ${v4}(1.0);
  ${gl ? v3 : "var"} factors = ${v3}(1.0);
  ${gl ? v3 : "var"} mapped = geometric;
  ${gl ? "float" : "var"} visibility = 1.0;
  ${scalar} fade = 1.0 - smoothstep(0.5 * settings.x, settings.x, length(point));
  ${
    splat?.body ??
    `
  ${gl ? v2 : "var"} p = uv${hex ? " * tiling.x" : ""};
  ${gl ? v2 : "let"} dx = ${dx}(p);
  ${gl ? v2 : "let"} dy = ${dy}(p);
  ${
    frame
      ? `
  ${gl ? v3 : "let"} a = ${dx}(point);
  ${gl ? v3 : "let"} b = ${dy}(point);
  ${scalar} signUV = 2.0 * step(0.0, dx.x * dy.y - dx.y * dy.x) - 1.0;
  ${gl ? v3 : "let"} tangent = (a * dy.y - b * dx.y) * signUV;
  ${gl ? v3 : "let"} bitangent = (b * dx.x - a * dy.x) * signUV;
  ${gl ? v3 : "let"} t = tangent - geometric * dot(tangent, geometric);
  ${gl ? v3 : "let"} u = t / max(length(t), 1e-12);
  ${gl ? v3 : "let"} v = cross(geometric, u);
  ${gl ? m3 : "let"} frame = ${m3}(u, v * sign(dot(v, bitangent)), geometric);`
      : ""
  }
  ${
    march
      ? `
  ${gl ? v3 : "let"} hit = tkMarch(heightMap, ${gl ? "" : "heightMapSampler, "}p, dx, dy, transpose(frame) * eye, transpose(frame) * sun, settings, tiling);
  p = hit.xy;
  visibility = hit.z;`
      : ""
  }
  ${hex ? `${gl ? m4 : "let"} tiles = tkTiles(p, tiling);` : ""}
  ${maps.paint ? `base = ${read("paint", false)};` : ""}
  ${images.detailMap ? `base = ${v4}(base.rgb * mix(${v3}(1.0), ${read("detailMap", false, true)}.rgb * 2.0, fade), base.a);` : ""}
  ${maps.rough ? `factors.x = ${read("rough", false)}.g;` : ""}
  ${maps.metal ? `factors.y = ${read("metal", false)}.b;` : ""}
  ${maps.occlusion ? `factors.z = ${read("occlusion", false)}.r;` : ""}
  ${
    maps.normals || images.detailNormalMap
      ? `
  ${gl ? v3 : "var"} slope = ${maps.normals ? `${read("normals", true)}.xyz` : `${v3}(0.0, 0.0, 1.0)`};
  ${maps.normals ? "slope.z = slope.z * 2.0 - 1.0;" : ""}
  ${
    images.detailNormalMap
      ? `
  ${gl ? v3 : "let"} micro = ${read("detailNormalMap", true, true)}.xyz;
  slope = ${v3}(slope.xy + micro.xy * fade, slope.z * mix(1.0, micro.z * 2.0 - 1.0, fade));`
      : ""
  }
  mapped = normalize(frame * ${v3}(slope.xy, max(0.0001, slope.z)));`
      : ""
  }`
  }
  return ${m4}(base, ${v4}(mapped, visibility), ${v4}(factors, 0.0), ${v4}(0.0));
}`;
  const code = gl
    ? `precision highp float;\nprecision highp int;\n${helpers}\nmat4 tkFinish(${params.join(", ")}) {${body}`
    : `fn tkFinish(${params.join(", ")}) -> mat4x4f {${body}\n${helpers}`;
  return { code, maps, vectors, sampling, filter };
}
