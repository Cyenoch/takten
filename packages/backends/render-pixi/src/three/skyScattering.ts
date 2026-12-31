export type SkyPass = "transmittance" | "multiple" | "view" | "panorama" | "aerial";

export const skyInputs = {
  transmittance: [],
  multiple: ["trans"],
  view: ["trans", "multi"],
  panorama: ["trans", "sky"],
  aerial: ["trans", "multi"],
} as const;

/** Same kilometre-scale spherical integrals on both backends. The LUT coordinates are
 * (sun cosine, sqrt(height)) and (longitude, signed sqrt(latitude)), respectively. */
export function scatteringShader(pass: SkyPass, language: "glsl" | "wgsl") {
  const gl = language === "glsl";
  const scalar = gl ? "float" : "let";
  const pair = gl ? "vec2" : "let";
  const triple = gl ? "vec3" : "let";
  const v2 = gl ? "vec2" : "vec2f";
  const v3 = gl ? "vec3" : "vec3f";
  const v4 = gl ? "vec4" : "vec4f";
  const float = gl ? "float" : "f32";
  const sample = (name: string, uv: string) =>
    gl
      ? `textureLod(${name}, ${uv}, 0.0)`
      : `textureSampleLevel(${name}, ${name}Sampler, ${uv}, 0.0)`;
  const loop = (index: string, count: number) =>
    `for (${gl ? "int" : "var"} ${index}=0; ${index}<${count}; ${index}++)`;
  const trans = (h: string, mu: string) => sample("trans", `tkAirUv(${h}, ${mu})`) + ".rgb";
  const common = `
${gl ? "vec2 tkAirUv(float h, float mu)" : "fn tkAirUv(h:f32, mu:f32) -> vec2f"} {
  return ${v2}(mu * 0.5 + 0.5, sqrt(clamp(h * 0.01, 0.0, 1.0)));
}
// Signed path length. A negative value designates the ground.
${gl ? "float tkAirPath(float h, float mu)" : "fn tkAirPath(h:f32, mu:f32) -> f32"} {
  ${scalar} radial = (6360.0 + h) * mu;
  ${scalar} ground = h * (12720.0 + h);
  ${scalar} disc = radial * radial - ground;
  if (radial < 0.0 && disc >= 0.0) {
    return -max(0.00001, ground / max(sqrt(disc) - radial, 0.00001));
  }
  return sqrt(radial * radial + (100.0 - h) * (12820.0 + h)) - radial;
}
${gl ? "float tkAirHeight(float h, float mu, float d)" : "fn tkAirHeight(h:f32, mu:f32, d:f32) -> f32"} {
  ${scalar} delta = h * (12720.0 + h) + d * (2.0 * (6360.0 + h) * mu + d);
  return max(0.0, delta / (sqrt(40449600.0 + delta) + 6360.0));
}
${gl ? "vec3 tkRayleigh(float h, vec4 coeff)" : "fn tkRayleigh(h:f32, coeff:vec4f) -> vec3f"} {
  return ${v3}(0.005802, 0.013558, 0.0331) * (coeff.x * exp(-h / 8.0));
}
${gl ? "float tkMie(float h, vec4 coeff)" : "fn tkMie(h:f32, coeff:vec4f) -> f32"} {
  return coeff.y * exp(-h / 1.2);
}
${gl ? "vec3 tkExtinction(float h, vec4 coeff)" : "fn tkExtinction(h:f32, coeff:vec4f) -> vec3f"} {
  ${scalar} ozone = coeff.w * max(0.0, 1.0 - abs(h - 25.0) / 15.0);
  return tkRayleigh(h, coeff) + ${v3}(tkMie(h, coeff)) + ${v3}(0.00065, 0.001881, 0.000085) * ozone;
}`;
  const hemisphere = `
  ${scalar} longitude = (uv.x - 0.5) * 6.283185307;
  ${scalar} band = 2.0 * uv.y - 1.0;
  ${scalar} latitude = band * ${pass === "view" ? "abs(band) * " : ""}1.570796327;
  ${triple} ray = ${v3}(cos(longitude) * cos(latitude), sin(latitude), sin(longitude) * cos(latitude));`;
  const atmosphere = `
  ${scalar} height = 100.0 * uv.y * uv.y;
  ${scalar} mu = uv.x * 2.0 - 1.0;`;
  let code: string;
  if (pass === "transmittance") {
    code = `${atmosphere}
  ${scalar} path = tkAirPath(height, mu);
  if (path < 0.0) { return ${v4}(0.0); }
  ${gl ? "vec3 depth" : "var depth"} = ${v3}(0.0);
  ${loop("i", 32)} {
    ${scalar} d = path * ((${float}(i) + 0.5) / 32.0);
    depth += tkExtinction(tkAirHeight(height, mu, d), coeff);
  }
  return ${v4}(exp(-depth * (path / 32.0)), 1.0);`;
  } else if (pass === "multiple") {
    // Average the first isotropic bounce and the fraction scattered into subsequent orders.
    code = `${atmosphere}
  ${gl ? "vec3 bounce" : "var bounce"} = ${v3}(0.0);
  ${gl ? "vec3 albedo" : "var albedo"} = ${v3}(0.0);
  ${loop("k", 12)} {
    ${scalar} y = (${float}(k) + 0.5) / 6.0 - 1.0;
    ${scalar} cosine = mu * y + sqrt(max(0.0, (1.0 - y*y) * (1.0 - mu*mu))) * cos(${float}(k) * 2.399963);
    ${scalar} path = tkAirPath(height, y);
    ${scalar} ds = abs(path) / 12.0;
    ${gl ? "vec3 through" : "var through"} = ${v3}(1.0);
    ${loop("i", 12)} {
      ${scalar} d = (${float}(i) + 0.5) * ds;
      ${scalar} h = tkAirHeight(height, y, d);
      ${scalar} sunMu = ((6360.0 + height) * mu + d * cosine) / (6360.0 + h);
      ${triple} ext = tkExtinction(h, coeff);
      ${triple} scatter = tkRayleigh(h, coeff) + ${v3}(0.9 * tkMie(h, coeff));
      ${triple} segment = exp(-ext * ds);
      ${triple} weight = through * (${v3}(1.0) - segment) * scatter / max(ext, ${v3}(1e-8));
      albedo += weight;
      bounce += weight * ${trans("h", "sunMu")};
      through *= segment;
    }
    if (path < 0.0) { bounce += through * ${trans("0.0", "mu")} * (4.0 * air.x * max(mu, 0.0)); }
  }
  return ${v4}(bounce * 0.07957747 / max(${v3}(12.0) - albedo, ${v3}(1.0)), 1.0);`;
  } else if (pass === "panorama") {
    code = `${hemisphere}
  ${pair} coords = ${v2}(uv.x, 0.5 + 0.5 * sign(band) * sqrt(abs(band)));
  ${gl ? "vec4" : "let"} result = ${sample("sky", "coords")};
  // The sun is narrower than a panorama texel. Integrate its limb over each
  // footprint so it cannot fall between four adjacent texels at the equator.
  if (length(ray - solar.xyz) > 0.015) { return result; }
  ${triple} east = ${v3}(-sin(longitude), 0.0, cos(longitude));
  ${triple} north = cross(east, ray);
  ${gl ? "float disc" : "var disc"} = 0.0;
  ${loop("i", 6)} {
    ${loop("j", 6)} {
      ${triple} offset = east * (cos(latitude) * (${float}(i) - 2.5)) + north * (${float}(j) - 2.5);
      ${scalar} radius = length(ray - solar.xyz + offset * (6.283185307 / (512.0 * 6.0))) / 0.00465;
      ${scalar} limb = 0.4 + 0.6 * sqrt(max(0.0, 1.0 - radius * radius));
      disc += (1.0 - smoothstep(0.78, 1.22, radius)) * limb;
    }
  }
  ${triple} light = ${trans("solar.w", "solar.y")} * (disc * (85.0 / 36.0));
  return ${v4}(min(result.rgb + light, ${v3}(65504.0)), result.a);`;
  } else {
    const aerial = pass === "aerial";
    const steps = aerial ? 10 : 24;
    code = `${
      aerial
        ? `
  ${triple} ray = normalize(rays * ${v3}(uv * 2.0 - ${v2}(1.0), 1.0));`
        : hemisphere
    }
  ${scalar} height = solar.w;
  ${scalar} path = tkAirPath(height, ray.y);
  ${scalar} distanceKm = ${aerial ? "min(abs(path), air.y)" : "abs(path)"};
  ${scalar} cosine = clamp(dot(ray, solar.xyz), -1.0, 1.0);
  ${scalar} phaseR = 0.0596831 * (1.0 + cosine * cosine);
  ${scalar} g = coeff.z;
  ${scalar} phaseM = 0.07957747 * (1.0 - g*g) / pow(max(0.0001, 1.0 + g*g - 2.0*g*cosine), 1.5);
  ${gl ? "vec3 through" : "var through"} = ${v3}(1.0);
  ${gl ? "vec3 radiance" : "var radiance"} = ${v3}(0.0);
  ${loop("i", steps)} {
    ${scalar} t = ${float}(i) / ${steps}.0;
    ${scalar} nextT = t + 1.0 / ${steps}.0;
    ${scalar} ds = (nextT * nextT - t * t) * distanceKm;
    ${scalar} d = t * t * distanceKm + 0.5 * ds;
    ${scalar} h = tkAirHeight(height, ray.y, d);
    ${scalar} sunMu = ((6360.0 + height) * solar.y + d * cosine) / (6360.0 + h);
    ${triple} direct = ${trans("h", "sunMu")};
    ${triple} ambient = ${sample("multi", "tkAirUv(h, sunMu)")}.rgb;
    ${triple} source = tkRayleigh(h, coeff) * (direct * phaseR + ambient)
      + (0.9 * tkMie(h, coeff)) * (direct * phaseM + ambient);
    ${triple} ext = tkExtinction(h, coeff);
    ${triple} segment = exp(-ext * ds);
    radiance += through * source * (${v3}(1.0) - segment) / max(ext, ${v3}(1e-8));
    through *= segment;
  }
  ${
    aerial
      ? ""
      : `if (path < 0.0) {
    ${scalar} sunMu = ((6360.0 + height) * solar.y + abs(path) * cosine) / 6360.0;
    radiance += through * (air.x * 0.318309886) * (${trans("0.0", "sunMu")} * max(sunMu, 0.0) + ${sample("multi", "tkAirUv(0.0, sunMu)")}.rgb);
  }`
  }
  return ${v4}(min(12.0 * radiance, ${v3}(65504.0)), dot(through, ${v3}(0.2126, 0.7152, 0.0722)));`;
  }
  const inputs = skyInputs[pass];
  if (gl)
    return `precision highp float;
precision highp int;
precision highp sampler2D;
uniform vec4 coeff, solar, air;
uniform mat3 rays;
varying vec2 vUv;
${inputs.map((name) => `uniform sampler2D ${name};`).join("\n")}
${common}
vec4 tkIntegrate(vec2 uv) {${code}
}
void main() { gl_FragColor = tkIntegrate(vUv); }`;
  const args = inputs.map((name) => `, ${name}:texture_2d<f32>, ${name}Sampler:sampler`).join("");
  return `fn tkIntegrate(uv:vec2f, coeff:vec4f, solar:vec4f, air:vec4f, rays:mat3x3f${args}) -> vec4f {${code}
}
${common}`;
}
