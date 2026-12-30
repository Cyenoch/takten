import {
  vfxLibraryFiles,
  readVfxLibrary,
  compileVfxShaders,
  type VfxDoc,
  type VfxLibrary,
  type VfxShaderBinding,
  type VfxShaderInstruction,
  type VfxShaderProgram,
} from "@takten/animation/vfx";
import { DataReader } from "@takten/assets";
import { readCurve, curveStops, sampleCurve, type Curve } from "@takten/tween";
import { compileShaderProgram } from "./compile";
import { SHADER_CACHE_VERSION, ShaderCompileError, type CompiledShader } from "./types";

function numberLiteral(value: number) {
  const text = String(value);
  return /[.e]/i.test(text) ? text : text + ".0";
}

const wave = `fn surfaceWave(dir: vec3<f32>, hit: vec3<f32>, elapsed: f32, power: f32, speed: f32) -> vec4<f32> {
  let cosine = clamp(dot(dir, hit), -1.0, 1.0);
  let angle = acos(cosine);
  let age = max(0.0, elapsed);
  let energy = select(0.0, power * (1.0 - smoothstep(0.42, 1.05, age)), elapsed >= 0.0);
  let delta = angle - age * speed;
  let front = 1.0 - smoothstep(0.015, 0.19, abs(delta));
  let tail = smoothstep(-1.4, -0.25, delta) * (1.0 - smoothstep(-0.16, 0.02, delta));
  let tangent = normalMatrix * (dir * cosine - hit);
  let slope = vec2<f32>(tangent.x, -tangent.y);
  let offset = slope / max(length(slope), 0.0001) * sin(delta * 15.0) * front;
  return vec4<f32>(offset, front, tail) * energy;
}`;

const outline = `fn spriteOutline(p: vec2<f32>, base: vec4<f32>, pixels: f32, ink: vec3<f32>) -> vec4<f32> {
  let stepUv = max(pixels, 0.0) / max(uSize, vec2<f32>(1.0));
  let dx = vec2<f32>(stepUv.x, 0.0);
  let dy = vec2<f32>(0.0, stepUv.y);
  let horizontal = max(source(saturate(p + dx)).a, source(saturate(p - dx)).a);
  let vertical = max(source(saturate(p + dy)).a, source(saturate(p - dy)).a);
  return base + vec4<f32>(ink, 1.0) * max(0.0, max(horizontal, vertical) - base.a);
}`;

const noise = `fn interference(p: vec3<f32>) -> f32 {
  return sin(p.x + sin(p.y)) + sin(p.y + sin(p.z)) + sin(p.z + sin(p.x));
}`;

const polar = `fn polarUv(p: vec2<f32>) -> vec2<f32> {
  let d = p - vec2<f32>(0.5);
  let r = length(d);
  return vec2<f32>(atan2(d.y, select(d.x, 1.0, r == 0.0)) / 6.2831853 + 0.5, r * 2.0);
}`;

/** Emit only reachable nodes, once per use. Authored IDs never become executable identifiers. */
function materialSource(
  name: string,
  file: string,
  graph: VfxShaderProgram,
  curves: ReadonlyMap<string, Curve>,
) {
  const declarations = ["// @name " + name];
  if (graph.target === "spatial") declarations.push("// @spatial opaque");
  if (graph.target === "shared") declarations.push("// @material");
  const helpers = new Set<string>();
  const bindings: Record<string, VfxShaderBinding> = {};
  const lines: string[] = [];
  const locations = new Map<number, string>();
  const curveNames = new Map<string, string>();
  let segments = 0;
  function curveFunction(path: string, location: string) {
    const existing = curveNames.get(path);
    if (existing) return existing;
    const curve = curves.get(path);
    if (!curve) throw new Error(location + ": missing curve " + path);
    const fn = "curve" + curveNames.size;
    curveNames.set(path, fn);
    const stops = curveStops(curve);
    segments += stops.length;
    if (segments > 4096) throw new Error(location + ": shader exceeds 4096 curve stops");
    const body = ["fn " + fn + "(t: f32) -> f32 {"];
    function literal(value: number) {
      if (!Number.isFinite(Math.fround(value)))
        throw new Error(location + ": curve value exceeds float32");
      return numberLiteral(value);
    }
    for (let i = 1; i < stops.length; i++) {
      const start = stops[i - 1]!,
        end = stops[i]!;
      const a = literal(sampleCurve(curve, start)),
        b = literal(sampleCurve(curve, end));
      if (Math.fround(end) <= Math.fround(start))
        throw new Error(location + ": curve stops overlap at float32 precision");
      body.push(
        `  if (t < ${numberLiteral(end)}) { return mix(${a}, ${b}, saturate((t - ${numberLiteral(start)}) / ${numberLiteral(end - start)})); }`,
      );
    }
    body.push("  return " + literal(curve.at(-1)!.v) + ";", "}");
    helpers.add(body.join("\n"));
    return fn;
  }
  function expression(
    { node: n, type, args, location }: VfxShaderInstruction,
    index: number,
  ): string {
    const ref = (port: string) => "g" + args[port];
    const values = Object.keys(args).map(ref).join(", ");
    switch (n.op) {
      case "constant":
        return typeof n.value === "number"
          ? numberLiteral(n.value)
          : type + "<f32>(" + n.value.map(numberLiteral).join(", ") + ")";
      case "attribute":
        return n.attribute === "time" ? "uTime" : n.attribute === "size" ? "uSize" : n.attribute;
      case "parameter":
      case "event": {
        const key = "field" + index;
        bindings[key] =
          n.op === "parameter"
            ? { op: n.op, name: n.name }
            : { op: n.op, event: n.event, slot: n.slot, field: n.field };
        declarations.push(
          "// @uniform " + key + ": " + (type === "float" ? "f32" : type + "<f32>"),
        );
        return key;
      }
      case "curve":
        return curveFunction(n.curve, location) + "(" + values + ")";
      case "swizzle":
        return values + "." + n.channels;
      case "add":
        return ref("left") + " + " + ref("right");
      case "subtract":
        return ref("left") + " - " + ref("right");
      case "multiply":
        return ref("left") + " * " + ref("right");
      case "normalize":
        return values + " / max(length(" + values + "), 0.000001)";
      case "noise":
        helpers.add(noise);
        return "interference(" + values + ")";
      case "wave":
        helpers.add(wave);
        return "surfaceWave(" + values + ")";
      case "viewAngle":
        return "saturate(dot(" + values + "))";
      case "texture":
        return "map(" + values + ")";
      case "outline":
        helpers.add(outline);
        return "spriteOutline(" + values + ")";
      case "refraction": {
        const mask = "saturate(" + ref("mask") + ")";
        return `source(${ref("uv")} + ${ref("offset")} * vec2<f32>(uSize.y / max(1.0, uSize.x), 1.0) * ${mask}) * ${mask}`;
      }
      case "depthFade":
        return "smoothstep(0.0, max(0.000001, " + values + "), depthGap)";
      case "uvFlow":
        return ref("uv") + " + " + ref("velocity") + " * " + ref("time");
      case "polar":
        helpers.add(polar);
        return "polarUv(" + values + ")";
      case "mask":
        return `smoothstep(0.0, max(0.000001, ${ref("high")} - ${ref("low")}), ${ref("value")} - ${ref("low")})`;
      case "dissolve":
        return `smoothstep(0.0, max(0.000001, ${ref("width")}), ${ref("value")} - ${ref("threshold")})`;
      case "gradient":
        return `mix(${ref("start")}, ${ref("end")}, saturate(${ref("factor")}))`;
      case "emissive":
        return `vec4<f32>(${ref("color")}, saturate(${ref("alpha")}))`;
      case "alpha":
        return ref("color") + " * saturate(" + ref("alpha") + ")";
      case "source":
      case "dot":
      case "cross":
      case "sin":
      case "abs":
      case "saturate":
        return n.op + "(" + values + ")";
    }
  }
  graph.instructions.forEach((instruction, index) => {
    lines.push("  let g" + index + " = " + expression(instruction, index) + ";");
  });
  const prefix = [...declarations, ...helpers, "fn effect(uv: vec2<f32>) -> vec4<f32> {"].join(
    "\n",
  );
  const start = prefix.split("\n").length + 1;
  graph.instructions.forEach(({ location }, i) => {
    locations.set(
      start + i,
      location.startsWith(file + ".") ? location.slice(file.length) : location,
    );
  });
  const source = [prefix, ...lines, "  return g" + graph.output + ";", "}"].join("\n");
  return {
    source,
    bindings,
    locations,
    identity: JSON.stringify([SHADER_CACHE_VERSION, source, bindings, [...locations]]),
  };
}

export function compileMaterial(
  material: ReturnType<typeof materialSource>,
  file: string,
  hash: string,
): CompiledShader {
  const { source, bindings, locations } = material;
  function bind(shader: CompiledShader): CompiledShader {
    return {
      ...shader,
      bindings,
      ...(shader.surface && { surface: bind(shader.surface) }),
    };
  }
  try {
    return bind(compileShaderProgram(source, file, hash, locations));
  } catch (error) {
    if (!(error instanceof ShaderCompileError)) throw error;
    const node = locations.get(error.line);
    throw new ShaderCompileError(
      node?.startsWith(".") ? file + node : (node ?? file),
      error.line,
      error.reason,
      error.column,
    );
  }
}

/** A project scan and an in-memory preview supply different bytes to the same dependency walk. */
export function* materialSources(
  doc: VfxDoc,
  file: string,
): Generator<string, ReturnType<typeof materialSource>[], unknown> {
  const roots = Object.entries(doc.definitions ?? {})
    .filter(([, g]) => g.kind === "material" && g.shader)
    .map(([id]) => id)
    .sort();
  if (!roots.length) return [];
  const libraries = new Map<string, VfxLibrary>();
  for (const path of vfxLibraryFiles(doc, libraries, roots)) {
    libraries.set(path, readVfxLibrary(new DataReader(yield path, path)));
  }
  const shaders = compileVfxShaders(doc, file, libraries);
  const curves = new Map<string, Curve>();
  const results = [];
  for (const id of roots) {
    const shader = shaders.get(id)!;
    for (const path of shader.curves)
      if (!curves.has(path)) curves.set(path, readCurve(new DataReader(yield path, path)));
    results.push(materialSource(id, file, shader, curves));
  }
  return results;
}
