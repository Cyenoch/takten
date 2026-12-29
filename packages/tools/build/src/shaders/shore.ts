import { shoreRippleSlots } from "@takten/render";

// Shared by all spatial backends. Both sampled attachments precede transparent draws.
export const shoreLibrary = /* wgsl */ `
var<uniform> shoreX: vec4<f32>;
var<uniform> shoreZ: vec4<f32>;
var<uniform> shoreWind: vec4<f32>;
var<uniform> shoreSky: vec3<f32>;
var<uniform> shoreSun: vec3<f32>;
var<uniform> shoreLight: vec3<f32>;
${shoreRippleSlots.map((name) => `var<uniform> ${name}: vec4<f32>;`).join("\n")}

fn shoreRing(p: vec2<f32>, drop: vec4<f32>, pixel: f32) -> vec3<f32> {
  let delta = p - drop.xy;
  let r2 = dot(delta, delta);
  let extent = drop.z + 0.1 + pixel;
  if (drop.w <= 0.0 || r2 > extent * extent) {
    return vec3<f32>(0.0);
  }
  let r = sqrt(max(0.000001, r2));
  let gap = r - drop.z;
  let width = 0.018 + 0.5 * pixel + 0.011 * drop.z;
  let lead = 1.0 - smoothstep(0.0, width * 2.1, abs(gap));
  let tail = 1.0 - smoothstep(0.0, width * 2.5, abs(gap + 0.10));
  let energy = drop.w / (1.0 + 8.0 * pixel);
  return vec3<f32>(delta * ((lead - tail * 0.54) / r), lead + 0.36 * tail) * energy;
}

// Periodic lattice values avoid a jump when the presentation phase wraps.
fn shoreNoise(p: vec2<f32>) -> f32 {
  let base = floor(p);
  let uv = fract(p);
  let ease = uv * uv * (3.0 - 2.0 * uv);
  let x = fract((base.x + vec4<f32>(0.0, 1.0, 0.0, 1.0)) / 32.0);
  let y = fract((base.y + vec4<f32>(0.0, 0.0, 1.0, 1.0)) / 32.0);
  let h = fract(x * (17.17 + 48.31 * y) + y * 41.73);
  let n = fract(h * (h + 1.71) * 37.21) * 2.0 - 1.0;
  return mix(mix(n.x, n.y, ease.x), mix(n.z, n.w, ease.x), ease.y);
}

// Trace from the water to the first visible opaque surface. Reject silhouettes
// too far in front of the ray and fade unsupported rays into the reflected sky.
fn shoreTrace(ray: vec3<f32>, scale: vec2<f32>, sky: vec3<f32>) -> vec4<f32> {
  let stepUv = vec2<f32>(ray.x, -ray.y) * scale;
  var startT = 0.0;
  var endT = 0.09;
  for (var i: i32 = 0; i < 11; i++) {
    let sampleUv = screenUv + stepUv * endT;
    let edge = min(sampleUv, vec2<f32>(1.0) - sampleUv);
    if (min(edge.x, edge.y) < 0.0) {
      break;
    }
    let gap = sourceGap(sampleUv) + endT * ray.z;
    if (gap < 0.0) {
      for (var j: i32 = 0; j < 3; j++) {
        let mid = 0.5 * (startT + endT);
        if (sourceGap(screenUv + stepUv * mid) + mid * ray.z < 0.0) {
          endT = mid;
        } else {
          startT = mid;
        }
      }
      let hit = screenUv + stepUv * endT;
      let error = abs(sourceGap(hit) + endT * ray.z);
      let weight = (1.0 - smoothstep(0.23 + endT * 0.12, 1.35 + endT * 0.38, error))
        * (1.0 - smoothstep(3.1, 7.5, endT)) * smoothstep(0.0, 0.035, min(edge.x, edge.y));
      return vec4<f32>(mix(sky, source(hit).rgb, weight), weight);
    }
    startT = endT;
    endT = endT * 1.40 + 0.09;
  }
  return vec4<f32>(sky, 0.0);
}

fn shoreSurface(tint: vec3<f32>, depthScale: f32, coverage: f32, current: vec2<f32>) -> vec4<f32> {
  let point = vec4<f32>(localPosition, 1.0);
  let p = vec2<f32>(dot(shoreX, point), dot(shoreZ, point));
  let dx = dpdx(p);
  let pixel = max(0.001, length(fwidth(p)) * 0.5);
  let scale = 1.0 / (uSize * max(0.001, length(dx)));
  let facing = abs(dot(viewNormal, viewDirection));
  let thickness = min(6.0, depthGap * max(0.04, facing) * max(0.0, depthScale));
  let deep = 1.0 - exp(-1.48 * thickness);
  let flow = saturate(length(current));
  let wind = select(vec2<f32>(1.0, 0.0), shoreWind.xy, dot(shoreWind.xy, shoreWind.xy) > 0.0);
  let side = vec2<f32>(-wind.y, wind.x);
  let v = vec2<f32>(dot(p, wind), dot(p, side));
  let time = shoreWind.w;
  let coarse = shoreNoise(v * vec2<f32>(0.49, 0.68) - vec2<f32>(time, 0.0));
  let broad = shoreNoise(v * vec2<f32>(1.45, 2.65) + vec2<f32>(-time, 0.72 * coarse));
  let bend = 0.78 * broad + 1.17 * coarse;
  let crest = shoreNoise(v * vec2<f32>(2.1, 6.8) + vec2<f32>(-time, bend - time + v.x * 0.94));
  let detail = shoreNoise(v * vec2<f32>(3.8, 16.2) + vec2<f32>(-time, bend + 0.34 * crest + time));
  let cap = shoreNoise(v * vec2<f32>(6.4, 31.7) + vec2<f32>(-2.0 * time, 0.56 * detail + 1.21 * bend - time - v.x * 2.36));
  let fine = 1.0 - smoothstep(0.014, 0.044, pixel);
  let middle = 1.0 - smoothstep(0.03, 0.096, pixel);
  let lift = 0.36 * broad + 0.65 * crest + 0.58 * middle * detail + 0.48 * fine * cap;
  let crossWave = 0.57 * coarse + 0.42 * broad - 0.45 * crest + 0.24 * cap * fine;
  // A current carries fine streaks along the channel while wind cuts across it.
  var drift = 0.0;
  if (flow > 0.0) {
    let channel = normalize(current);
    let across = vec2<f32>(-channel.y, channel.x);
    let stream = vec2<f32>(dot(p, channel) * 2.7 - 2.0 * time, dot(p, across) * 10.0 + 0.47 * broad);
    drift = shoreNoise(stream) * flow * middle;
  }
  var rings = vec3<f32>(0.0);
  ${shoreRippleSlots.map((name) => `rings += shoreRing(p, ${name}, pixel);`).join("\n  ")}
  let rough = (0.056 + 0.104 * shoreWind.z + 0.041 * flow) * (0.55 + 0.45 * deep);
  let slope = (side * lift + wind * (0.61 * crossWave)) * rough + current * (0.09 * drift) + rings.xy * 0.28;
  let right = dx / max(0.00001, length(dx));
  let horizontal = dot(slope, right);
  let vertical = dot(slope, vec2<f32>(right.y, -right.x));
  let wave = vec3<f32>(horizontal, vertical * viewNormal.z, -vertical * viewNormal.y);
  let normal = normalize(viewNormal + wave);
  let ray = reflect(-viewDirection, normal);
  let offset = vec2<f32>(horizontal, -vertical) * scale;
  let shift = offset * (0.09 + 0.65 * deep);
  let bedUv = screenUv - shift;
  let bedGap = sourceGap(bedUv);
  // The surface rises in screen space when looking across it. Test the
  // refracted sample against that plane as well as the camera depth.
  let plane = dot(viewNormal.xy, vec2<f32>(-shift.x, shift.y) / scale);
  let submerged = bedGap * facing > max(0.0, plane) && abs(bedGap - depthGap) < 0.24 + depthGap * 0.52;
  let bed = source(select(screenUv, bedUv, submerged)).rgb;
  let sun = max(0.0, dot(shoreLight, viewNormal));
  let irradiance = 0.57 * shoreSky + 0.93 * sun * shoreSun;
  let body = tint * surfaceTint * irradiance * mix(vec3<f32>(1.03, 1.07, 0.98), vec3<f32>(0.40, 0.77, 0.77), deep);
  let filterColor = exp(-thickness * vec3<f32>(2.92, 1.96, 1.58));
  let caustic = 1.0 - smoothstep(0.015, 0.16, abs(broad + 0.57 * crest + 0.23 * detail));
  let shallows = bed * (vec3<f32>(0.88, 0.96, 0.98) + 0.32 * sun * caustic * shoreSun);
  let under = mix(body, shallows, filterColor);
  let angle = 1.0 - saturate(dot(normal, viewDirection));
  let fresnel = 0.036 + 0.89 * pow(angle, 2.2);
  let sky = shoreSky * (0.22 + 0.46 * angle + 0.085 * coarse + 0.07 * broad + 0.067 * lift)
    + shoreSun * (1.0 - sun) * (0.11 + 0.083 * coarse);
  let reflected = shoreTrace(ray, scale, sky);
  // A parallel camera sees the same solar angle over the entire sheet.
  // Only the short, unshadowed facets carry the tight solar highlight.
  let alignment = saturate(dot(ray, shoreLight));
  let glint = pow(alignment, 112.0) * 0.052
    + pow(alignment, 690.0) * smoothstep(0.12, 0.86, cap + 0.31 * detail) * 0.29 * fine;
  let fleck = smoothstep(0.98, 1.49, lift + 0.21 * cap + 0.091 * coarse + 0.36 * drift);
  let swell = 0.5 + 0.5 * crest;
  let tide = max(0.0, 0.032 + 0.029 * coarse + 0.021 * broad - 0.012 * crest);
  let lap = abs(thickness - tide - 0.033);
  let edge = (1.0 - smoothstep(0.004, 0.044, lap)) * smoothstep(0.05, 0.97, swell + broad * 0.35);
  let glitter = shoreSun * (glint + fleck * (0.075 + 0.32 * sun) * fine) * (1.0 - reflected.a);
  let sheen = shoreSky * (0.29 * edge + 0.14 * min(1.0, rings.z));
  let lightness = 1.0 + lift * 0.14 + 0.072 * coarse + 0.16 * drift;
  let color = mix(under * lightness, reflected.rgb, saturate(fresnel + 0.13 + 0.13 * reflected.a)) + glitter + sheen;
  let wash = 0.32 + 0.68 * smoothstep(tide, tide + 0.026, thickness);
  let alpha = saturate(coverage) * smoothstep(0.0, 0.013, thickness) * wash;
  return vec4<f32>(max(vec3<f32>(0.0), color) * alpha, alpha) * horizonVisibility;
}
`;
