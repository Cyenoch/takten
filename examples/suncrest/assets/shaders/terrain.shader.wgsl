// @spatial pbr

fn hash21(p: vec2<f32>) -> f32 {
  let h = dot(p, vec2<f32>(127.1, 311.7));
  return fract(sin(h) * 43758.5453123);
}

fn valueNoise(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = hash21(i);
  let b = hash21(i + vec2<f32>(1.0, 0.0));
  let c = hash21(i + vec2<f32>(0.0, 1.0));
  let d = hash21(i + vec2<f32>(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

fn fbm2(p: vec2<f32>) -> f32 {
  let n1 = valueNoise(p);
  let n2 = valueNoise(p * 2.03 + vec2<f32>(17.3, 9.2));
  let n3 = valueNoise(p * 4.07 + vec2<f32>(3.1, 29.7));
  let n4 = valueNoise(p * 8.13 + vec2<f32>(43.7, 11.9));
  return n1 * 0.50 + n2 * 0.27 + n3 * 0.15 + n4 * 0.08;
}

fn sampleSplat(uv: vec2<f32>) -> vec4<f32> {
  let inX = 1.0 - smoothstep(248.0, 255.5, abs(localPosition.x));
  let inZ = 1.0 - smoothstep(248.0, 255.5, abs(localPosition.z));
  let inValley = inX * inZ;
  let worldUv = localPosition.xz * (1.0 / 512.0) + vec2<f32>(0.5, 0.5);
  let texUv = clamp(worldUv, vec2<f32>(0.002, 0.002), vec2<f32>(0.998, 0.998));
  let raw = map(texUv);
  return vec4<f32>(raw.rgb * inValley, mix(0.92, raw.a, inValley));
}

fn effect(uv: vec2<f32>) -> vec4<f32> {
  let wn = normalize(transpose(normalMatrix) * viewNormal);
  let splat = sampleSplat(uv);
  let xz = localPosition.xz;

  // Smooth multi-scale continuous noise + crisp high-frequency OTS ground grain (zero blocky grid squares)
  let p = xz;
  let macroN = fbm2(p * 0.036);
  let turfN = fbm2(vec2<f32>(p.x * 0.14 + p.y * 0.06, p.y * 0.18));
  let bladeN = fbm2(p * 0.72 + vec2<f32>(5.4, 13.1));
  let fineGrain = valueNoise(p * 2.6 + vec2<f32>(19.2, 7.8));
  let microGrit = valueNoise(p * 5.4 + vec2<f32>(3.7, 21.4)) * 0.56 + valueNoise(p * 11.8 + vec2<f32>(17.1, 8.3)) * 0.44;
  let tuftContrast = smoothstep(0.32, 0.74, bladeN * 0.62 + microGrit * 0.38);

  // Deep lush sunlit highland grass, forest-floor pine shade, and warm upland ochre
  let grassDeep = vec3<f32>(0.034, 0.098, 0.024);
  let grassMid = vec3<f32>(0.072, 0.178, 0.044);
  let grassSun = vec3<f32>(0.155, 0.258, 0.066);
  let uplandGold = vec3<f32>(0.272, 0.200, 0.076);
  let soilLoam = vec3<f32>(0.148, 0.092, 0.045);

  var turfCol = mix(grassDeep, grassMid, clamp(turfN * 0.68 + tuftContrast * 0.36, 0.0, 1.0));
  turfCol = mix(turfCol, grassSun, smoothstep(0.40, 0.82, turfN) * 0.62 + microGrit * 0.22);
  turfCol = mix(turfCol, grassDeep * 0.76, smoothstep(0.58, 0.86, microGrit * 0.55 + bladeN * 0.45) * 0.42);
  let altDry = smoothstep(7.0, 26.0, localPosition.y) * smoothstep(0.36, 0.72, macroN);
  turfCol = mix(turfCol, uplandGold, altDry * 0.56);
  let soilPatch = smoothstep(0.60, 0.80, macroN * 0.68 + bladeN * 0.32);
  turfCol = mix(turfCol, soilLoam, soilPatch * 0.55);

  // Dramatic canyon sandstone, terracotta & dark slate strata on ridges and slopes
  let strataRaw = fbm2(vec2<f32>(macroN * 3.4, localPosition.y * 0.46 + bladeN * 0.35));
  let strataBand = smoothstep(0.28, 0.76, strataRaw);
  let slateDark = vec3<f32>(0.066, 0.066, 0.076);
  let slateMid = vec3<f32>(0.142, 0.132, 0.122);
  let terracotta = vec3<f32>(0.335, 0.140, 0.064);
  let ochre = vec3<f32>(0.455, 0.252, 0.112);
  let rockBase = mix(slateDark, slateMid, bladeN * 0.62 + microGrit * 0.30);
  let rockWarm = mix(terracotta, ochre, strataBand * 0.70 + microGrit * 0.26);
  let cliffStone = mix(rockBase, rockWarm, smoothstep(0.26, 0.72, strataRaw * 0.65 + macroN * 0.35));

  let slope = 1.0 - clamp(wn.y, 0.0, 1.0);
  let cliffMask = smoothstep(0.055, 0.155, slope);
  let ridgeScrub = smoothstep(26.0, 56.0, localPosition.y) * smoothstep(0.45, 0.12, slope);
  var albedo = mix(turfCol, cliffStone, cliffMask);
  albedo = mix(albedo, vec3<f32>(0.24, 0.21, 0.12), ridgeScrub * 0.42);

  // POI compacted gravel & weathered concrete aprons with crisp aggregate speckle
  let padBase = mix(vec3<f32>(0.130, 0.133, 0.138), vec3<f32>(0.210, 0.205, 0.192), bladeN * 0.55 + microGrit * 0.38);
  let padEdgeWear = smoothstep(0.58, 0.84, bladeN * 0.7 + microGrit * 0.3);
  let padCol = mix(padBase, vec3<f32>(0.092, 0.095, 0.100), padEdgeWear * 0.34);
  albedo = mix(albedo, padCol, clamp(splat.b * 0.96, 0.0, 1.0));

  // Crisp dark charcoal asphalt roads with warm dirt/gravel verges
  let shoulder = smoothstep(0.12, 0.46, splat.r) * (1.0 - smoothstep(0.48, 0.76, splat.r));
  let crown = smoothstep(0.50, 0.84, splat.r);
  let gravelCol = mix(vec3<f32>(0.208, 0.156, 0.098), vec3<f32>(0.292, 0.222, 0.142), microGrit * 0.58);
  let rut = 0.5 + 0.5 * sin((xz.x + xz.y) * 1.4 + macroN * 2.5);
  let asphaltCol = mix(vec3<f32>(0.046, 0.050, 0.058), vec3<f32>(0.090, 0.094, 0.104), rut * 0.32 + microGrit * 0.26);
  albedo = mix(albedo, gravelCol, clamp(shoulder * 0.92, 0.0, 1.0));
  albedo = mix(albedo, asphaltCol, clamp(crown * 0.97, 0.0, 1.0));

  // Hydro Basin & riverbanks: damp pebble gravel rim into deep turquoise-teal reservoir water
  let bankMask = smoothstep(0.10, 0.42, splat.g) * (1.0 - smoothstep(0.45, 0.78, splat.g));
  let pebbleCol = mix(vec3<f32>(0.130, 0.126, 0.108), vec3<f32>(0.232, 0.210, 0.172), microGrit);
  albedo = mix(albedo, pebbleCol, clamp(bankMask * 0.92, 0.0, 1.0));

  let waterMask = smoothstep(0.42, 0.82, splat.g);
  let ripple = fbm2(p * 0.34);
  let waterDeep = vec3<f32>(0.014, 0.138, 0.198);
  let waterShallow = vec3<f32>(0.050, 0.345, 0.388);
  let waterCol = mix(waterDeep, waterShallow, clamp(0.22 + ripple * 0.62 + fineGrain * 0.12, 0.0, 1.0));
  albedo = mix(albedo, waterCol, clamp(waterMask, 0.0, 1.0));

  let ao = clamp(splat.a, 0.54, 1.0);
  return vec4<f32>(albedo * ao, 1.0);
}

fn tangentNormal(uv: vec2<f32>) -> vec3<f32> {
  let wn = normalize(transpose(normalMatrix) * viewNormal);
  let splat = sampleSplat(uv);
  let p = localPosition.xz;

  let h0 = fbm2(p * 0.9) * 0.65 + valueNoise(p * 3.8) * 0.35;
  let hx = fbm2((p + vec2<f32>(0.18, 0.0)) * 0.9) * 0.65 + valueNoise((p + vec2<f32>(0.18, 0.0)) * 3.8) * 0.35;
  let hz = fbm2((p + vec2<f32>(0.0, 0.18)) * 0.9) * 0.65 + valueNoise((p + vec2<f32>(0.0, 0.18)) * 3.8) * 0.35;

  let slope = 1.0 - clamp(wn.y, 0.0, 1.0);
  let strength = mix(0.62, 0.96, smoothstep(0.06, 0.22, slope)) * (1.0 - smoothstep(0.42, 0.82, splat.g) * 0.78);
  let nx = (h0 - hx) * strength;
  let nz = (h0 - hz) * strength;
  return normalize(vec3<f32>(nx, nz, 1.0));
}

fn materialFactors(uv: vec2<f32>) -> vec2<f32> {
  let wn = normalize(transpose(normalMatrix) * viewNormal);
  let splat = sampleSplat(uv);
  let micro = valueNoise(localPosition.xz * 2.4) * 0.55 + valueNoise(localPosition.xz * 6.8) * 0.45;
  let slope = 1.0 - clamp(wn.y, 0.0, 1.0);
  let cliff = smoothstep(0.08, 0.24, slope);

  let turfRough = mix(0.72, 0.95, micro);
  let rockRough = mix(0.84, 0.94, micro);
  var rough = mix(turfRough, rockRough, cliff);
  rough = mix(rough, 0.82, splat.b);
  rough = mix(rough, 0.74, splat.r);
  rough = mix(rough, 0.12, smoothstep(0.42, 0.82, splat.g));

  let metal = mix(0.02, 0.06, smoothstep(0.42, 0.82, splat.g));
  return vec2<f32>(clamp(rough, 0.08, 0.96), metal);
}
