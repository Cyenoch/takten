/** Columns contain displacement, analytic normal and the horizontal Jacobian determinant. */
export function gerstnerShader(language: "glsl" | "wgsl") {
  const gpu = language === "wgsl";
  const vector = gpu ? "vec3f" : "vec3";
  const matrix = gpu ? "mat3x3f" : "mat3";
  const scalar = gpu ? "let" : "float";
  const variable = gpu ? "var" : "vec3";
  const signature = gpu
    ? "fn tkGerstner(p: vec2f, waves: mat4x4f, phases: vec4f) -> mat3x3f"
    : "mat3 tkGerstner(vec2 p, mat4 waves, vec4 phases)";
  return `
${signature} {
  ${variable} offset = ${vector}(0.0);
  ${variable} dx = ${vector}(1.0, 0.0, 0.0);
  ${variable} dz = ${vector}(0.0, 0.0, 1.0);
  for (${gpu ? "var" : "int"} i = 0; i < 4; i++) {
    ${gpu ? "let" : "vec4"} wave = waves[i];
    if (wave.z == 0.0) { break; }
    ${scalar} phase = dot(wave.xy, p) + phases[i];
    // Some WebGL implementations approximate highp sin/cos to only 1e-4.
    // Split pi to preserve the small remainder, then evaluate on [-pi/2, pi/2].
    ${scalar} turns = floor(phase * 0.3183098861837907 + 0.5);
    ${scalar} signSC = 1.0 - 2.0 * (turns - 2.0 * floor(turns * 0.5));
    ${scalar} x = (phase - turns * 3.140625) - turns * 0.0009676535897932385;
    ${scalar} y = x * x;
    ${scalar} s = signSC * x * (1.0 + y * (-1.0/6.0 + y * (1.0/120.0 + y *
       (-1.0/5040.0 + y * (1.0/362880.0 - y/39916800.0)))));
    ${scalar} c = signSC * (1.0 + y * (-0.5 + y * (1.0/24.0 + y * (-1.0/720.0 + y *
       (1.0/40320.0 + y * (-1.0/3628800.0 + y/479001600.0))))));
    offset += ${vector}(wave.x * wave.w * c, wave.z * s, wave.y * wave.w * c);
    ${gpu ? "let" : "vec3"} slope = ${vector}(-wave.x * wave.w * s, wave.z * c, -wave.y * wave.w * s);
    dx += wave.x * slope;
    dz += wave.y * slope;
  }
  ${gpu ? "let" : "vec3"} n = cross(dz, dx);
  return ${matrix}(offset, normalize(n), ${vector}(n.y, 0.0, 0.0));
}`;
}

/** Both the update pass and this lookup use native pixel coordinates increasing towards +Z. */
export function rippleGradient(language: "glsl" | "wgsl") {
  const gpu = language === "wgsl";
  const vector = gpu ? "vec2f" : "vec2";
  const value = gpu ? "let" : "float";
  const tap = (offset: string) =>
    gpu
      ? "textureSampleLevel(image, s, uv " + offset + ", 0.0).r"
      : "textureLod(tkRipples, uv " + offset + ", 0.0).r";
  const signature = gpu
    ? "fn tkWake(p: vec2f, domain: vec4f, image: texture_2d<f32>, s: sampler) -> vec3f"
    : "vec3 tkWake(vec2 p, vec4 domain)";
  return `
${signature} {
  if (domain.w == 0.0) { return ${gpu ? "vec3f" : "vec3"}(0.0); }
  ${gpu ? "let" : "vec2"} uv = (p * domain.z - domain.xy) * domain.w;
  ${gpu ? "let" : "vec2"} edge = min(uv, 1.0 - uv);
  ${value} fade = smoothstep(0.0, 0.08, min(edge.x, edge.y));
  ${gpu ? "let" : "vec2"} delta = ${vector}(domain.w, 0.0);
  ${value} left = ${tap("- delta")};
  ${value} right = ${tap("+ delta")};
  ${value} down = ${tap("- delta.yx")};
  ${value} up = ${tap("+ delta.yx")};
  ${gpu ? "let" : "vec2"} slope = ${vector}(left - right, down - up) * (0.1 * domain.z);
  ${value} crest = smoothstep(0.12, 0.45, 0.25 * (left + right + down + up));
  return ${gpu ? "vec3f" : "vec3"}(slope, crest) * fade;
}`;
}

/** World-space cells use bounded arithmetic so the two devices agree without a noise texture. */
export function waterFields(language: "glsl" | "wgsl") {
  const gpu = language === "wgsl";
  const v = gpu ? "vec2f" : "vec2";
  const vector = gpu ? "let" : "vec2";
  const index = gpu ? "var" : "int";
  const scalar = gpu ? "let" : "float";
  const mutable = gpu ? "var" : "float";
  const cells = gpu ? "fn tkCell(p: vec2f) -> f32" : "float tkCell(vec2 p)";
  const light = gpu
    ? "fn tkCaustic(p: vec2f, time: f32) -> f32"
    : "float tkCaustic(vec2 p, float time)";
  const foam = gpu
    ? "fn tkFoam(p: vec2f, time: f32, gap: f32, params: vec4f, crest: f32) -> f32"
    : "float tkFoam(vec2 p, float time, float gap, vec4 params, float crest)";
  return `
${cells} {
  ${vector} cell = floor(p);
  ${vector} f = fract(p);
  ${mutable} first = 4.0;
  ${mutable} second = 4.0;
  for (${index} y = -1; y <= 1; y++) {
    for (${index} x = -1; x <= 1; x++) {
      ${vector} shift = ${gpu ? "vec2f(vec2i(x,y))" : "vec2(x,y)"};
      ${vector} seed = fract((cell + shift) * ${v}(0.1031, 0.11369));
      ${vector} jitter = fract((seed.xy + seed.yx * 0.27) * (seed.yx + 3.71) * 9.73);
      ${vector} delta = shift + jitter * 0.76 + 0.12 - f;
      ${scalar} d = dot(delta, delta);
      second = min(second, max(first, d));
      first = min(first, d);
    }
  }
  return 1.0 - smoothstep(0.0, 0.19, second - first);
}

${light} {
  ${scalar} a = tkCell(p * 1.37 + time * ${v}(0.27, -0.18));
  ${scalar} b = tkCell(p.yx * 1.91 + time * ${v}(-0.21, 0.31));
  return (a + b) * 0.65 + a * b;
}

${foam} {
  ${scalar} wave = sin(dot(p, ${v}(7.7, 2.9)) + time * 1.7) *
    sin(dot(p, ${v}(-3.4, 10.1)) - time * 2.2);
  ${scalar} bank = 1.0 - smoothstep(0.0, max(1e-5, params.x * (0.8 + wave * 0.2)), gap);
  return clamp(max(bank * step(1e-5, params.x), crest) * (0.78 + 0.22 * wave) * params.y, 0.0, 1.0);
}`;
}
