import type { App } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import { detCos, detSin } from "@takten/math";
import type { Cover } from "./outpost";
import type { PlatformApi } from "@takten/platform";
import { defineShader, PostShader, Render, setUniforms, shaderHandle } from "@takten/render";
import type { SceneContext } from "@takten/scene/runtime";

import { type Models, saturate } from "./models";
import { coneCosine, coneSine, eyeHeight, joinWidth, peripheralRadius } from "./sight";
import { type Fighter, type Match, pitch, foreshortening, sight } from "./state";

const maskSize = 256;
const maskWidth = sight * 2;
const horizon = (1.06 * detCos(pitch)) / foreshortening;

// The map has static, axis-aligned cover. Extrude its far faces away from the
// viewer into a small angular visibility mask. Hits and spotting use Rapier.
function visibility(
  app: App,
  context: SceneContext,
  platform: PlatformApi,
  cover: readonly Cover[],
) {
  const canvas = platform.createCanvas(maskSize, maskSize);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Frostline requires a 2D context for the visibility mask");
  const texture = app.get(Render).createCanvasTexture(canvas, { label: "relay.visibility" });
  context.onCleanup(() => texture.dispose());
  let lastX = Infinity,
    lastZ = Infinity,
    lastEye = 0;
  const scale = maskSize / maskWidth;
  ctx.setTransform(scale, 0, 0, scale, maskSize * 0.5, maskSize * 0.5);
  function cast(ax: number, az: number, bx: number, bz: number, projection: number) {
    ctx!.moveTo(ax, az);
    ctx!.lineTo(bx, bz);
    ctx!.lineTo(bx * projection, bz * projection);
    ctx!.lineTo(ax * projection, az * projection);
    ctx!.closePath();
  }
  function paint(x: number, z: number, eye: number) {
    if (eye === lastEye && Math.abs(x - lastX) + Math.abs(z - lastZ) < 0.022) return;
    lastEye = eye;
    lastX = x;
    lastZ = z;
    ctx!.fillStyle = "black";
    ctx!.fillRect(-sight, -sight, maskWidth, maskWidth);
    ctx!.fillStyle = "white";
    ctx!.beginPath();
    for (const wall of cover) {
      const dx = wall.x - x,
        dz = wall.z - z;
      if (Math.abs(dx) > sight + wall.hx || Math.abs(dz) > sight + wall.hz) continue;
      // Similar triangles project the top edge onto the snow behind the cover.
      const projection = eye / Math.max(eye / 64, eye - wall.height);
      if (wall.type === "tank") {
        // Project the visible semicircle of a round tank from the tangent points.
        const distance2 = dx * dx + dz * dz;
        const axis = 1 - (wall.hx * wall.hx) / distance2;
        const side = wall.hx * Math.sqrt(Math.max(0, axis) / distance2);
        cast(
          dx * axis + dz * side,
          dz * axis - dx * side,
          dx * axis - dz * side,
          dz * axis + dx * side,
          projection,
        );
        continue;
      }
      const l = dx - wall.hx,
        r = dx + wall.hx,
        t = dz - wall.hz,
        b = dz + wall.hz;
      if (r > 0) cast(r, t, r, b, projection);
      if (l < 0) cast(l, b, l, t, projection);
      if (b > 0) cast(r, b, l, b, projection);
      if (t < 0) cast(l, t, r, t, projection);
    }
    ctx!.fill();
    texture.markDirty();
  }
  return { paint, handle: texture.handle };
}

const blizzard = defineShader({
  name: "Frostline",
  uniforms: {
    uView: "vec4",
    uRing: "vec4",
    uNext: "vec4",
    uImpact: "vec4",
    uAim: "vec4",
    uBasis: "vec2",
  },
  fragment: `
float hash21(vec2 p) {
  vec3 p3 = fract(p.xyx * vec3(.1031,.1030,.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x+p3.y)*p3.z);
}
float noise(vec2 p) {
  vec2 i=floor(p), f=fract(p);
  f=f*f*(3.-2.*f);
  return mix(mix(hash21(i),hash21(i+vec2(1,0)),f.x),
             mix(hash21(i+vec2(0,1)),hash21(i+1.),f.x),f.y);
}
float flakes(vec2 p, float t) {
  vec2 grid = p - vec2(.64,.97)*t;
  float seed = hash21(floor(grid));
  vec2 local = fract(grid) - .15 - .7*fract(seed*vec2(19.,73.));
  local.x -= local.y*.58;
  float d = max(abs(local.x)*1.35,abs(local.y));
  return (1.-smoothstep(.006,.026,d)) * smoothstep(.35,1.,seed);
}
float shadow(vec2 at) {
  vec2 uv = at / ${maskWidth}. + .5;
  vec2 e = vec2(.0042 + .00047 * length(at),0.);
  float occluded = map(uv).r * 4.;
  occluded += (map(uv+e).r+map(uv-e).r+map(uv+e.yx).r+map(uv-e.yx).r)*2.;
  occluded += map(uv+e.xx).r + map(uv-e.xx).r + map(uv+e-e.yx).r + map(uv-e+e.yx).r;
  return occluded / 16.;
}
vec3 storm(vec3 color, vec2 point, float d, float time) {
  vec2 drift = point * .86 + vec2(.43,-.68)*time;
  float fog = noise(drift)*.68 + noise(drift*2.65+time*.97)*.32;
  float warp = fog-.5;
  float m = d + warp * .78;
  float wall = smoothstep(-.09,.13,d);
  float energy = exp(-abs(m)*2.14);
  float arc = 1.-smoothstep(.011,.055,abs(d+.29*warp+.061*(noise(drift*8.)-.5)));
  vec3 vapor = mix(vec3(.135,.037,.35),vec3(.7,.28,1.),fog);
  color = mix(color, color*vec3(.49,.25,.83)+.69*vapor,wall*.93);
  color += vec3(.43,.12,.86) * energy * (.54+.88*fog);
  color += vec3(.91,.8,1.) * (arc*.93+exp(-abs(d)*21.)*.51);
  float sparks = flakes(point*1.7, -time*2.);
  return color + sparks*energy*vec3(.94,.82,1.);
}
vec4 effect(vec2 uv) {
  vec2 screen = uv-.5;
  vec2 down = vec2(-uBasis.y,uBasis.x);
  vec2 offset = mat2(uBasis,down)*(screen*uView.zw) - uAim.xy*uAim.z;
  vec2 point = uView.xy + offset - down*uRing.w;
  float t = uImpact.w;
  float range = length(offset);
  float edge = dot(screen,screen)*2.;
  vec3 rgb = source(uv).rgb;
  float light = smoothstep(.24,.66,rgb.r-rgb.b);
  float haze = noise(point*.34+vec2(t*.07,-t*.05));
  float drift = (haze-.5)*.28;
  float forward = dot(offset,uAim.xy);
  float side = abs(dot(offset,vec2(uAim.y,-uAim.x)));
  float cone = side*${coneCosine} - forward*${coneSine};
  float circle = range-${peripheralRadius};
  float overlap = max(0.,${joinWidth}-abs(cone-circle));
  float boundary = min(cone,circle)-overlap*overlap/${4 * joinWidth};
  float feather = .49 + .037*range;
  float nearby = 1.-smoothstep(-feather,feather,boundary+drift);
  float farFog = smoothstep(${sight - 3}.,${sight}.,range+drift);
  float field = nearby*(1.-farFog);
  float veil = shadow(offset)*smoothstep(.65,1.38,range);
  // Keep the relief of roofs, trails and pines in the unobserved ground.
  // Dynamic actors and loot are culled before this pass.
  float visible = field*(1.-veil);
  float luma = dot(rgb,vec3(.2126,.7152,.0722));
  float chroma = max(max(rgb.r,rgb.g),rgb.b)-min(min(rgb.r,rgb.g),rgb.b);
  float accent = smoothstep(.21,.58,chroma);
  vec3 lit = mix(vec3(luma),rgb,.78+.30*accent)*vec3(1.,1.03,1.08);
  lit += light * vec3(.16,.058,.015);
  lit += vec3(.004,.009,.022);
  float eddy = noise(point*.115+vec2(-.032,.038)*t);
  vec3 shade = mix(vec3(.006,.014,.036),vec3(.023,.06,.116),haze*eddy);
  vec3 terrain = mix(vec3(luma),rgb,.18)*vec3(.17,.27,.42);
  shade += terrain*(.75+.3*haze);
  rgb = mix(shade,lit,visible);
  rgb *= 1.-.36*edge;
  float band = smoothstep(.29,.55,abs(screen.y));
  rgb *= 1.-band*.4;
  float d = length(point-uRing.xy)-uRing.z;
  if(d>-3.)rgb=storm(rgb,point,d,t);
  if(uNext.z>0.) {
    vec2 delta = point-uNext.xy;
    float next = abs(length(delta)-uNext.z);
    if(next < .12) {
      float dash = fract(atan(delta.y,delta.x)*floor(uNext.z*6.)*.15915494);
      rgb = mix(rgb,vec3(.67,1.,.97),(.16+.5*field)*step(.35,dash)*(1.-smoothstep(.018,.057,next)));
    }
  }
  float snow = flakes(point*.57,t*.54)*.58 + flakes(point*1.33,t*1.65)*.31;
  rgb += snow*vec3(.84,.95,1.)*(.23+.77*field);
  float warn = uNext.w * smoothstep(.16,.69,edge);
  rgb += vec3(.34,.046,.5) * warn;
  float from = dot(normalize(screen+vec2(.00001)),uImpact.xy);
  float hit = uImpact.z * (1. + 2.*smoothstep(.8,1.,from));
  rgb = mix(rgb,vec3(1.,.117,.056),min(.82,hit*.28*smoothstep(.135,.55,edge)));
  return vec4(rgb,1.);
}`,
});

export function weather(
  app: App,
  context: SceneContext,
  { assets, world }: Models,
  camera: EntityId,
  platform: PlatformApi,
  cover: readonly Cover[],
) {
  if (platform.name === "headless") return;
  const mask = visibility(app, context, platform, cover);
  world.add(camera, PostShader, { shader: shaderHandle(assets, blizzard), map: mask.handle });
  return (
    round: Match,
    hero: Fighter,
    x: number,
    z: number,
    width: number,
    height: number,
    recoil: number,
  ) => {
    mask.paint(x, z, eyeHeight(hero));
    const reduced = platform.getDisplay?.().reducedMotion;
    const hit = hero.hurt ? saturate(1 - (round.elapsed + round.finished - hero.hurt) / 23) : 0;
    const length = Math.max(0.01, Math.sqrt(hero.sourceX ** 2 + hero.sourceZ ** 2));
    const outside = Math.sqrt((x - round.centerX) ** 2 + (z - round.centerZ) ** 2) - round.radius;
    const c = detCos(round.heading),
      s = detSin(round.heading);
    setUniforms(world, camera, PostShader, blizzard, {
      uBasis: [c, s],
      uView: [x, z, width, height / foreshortening],
      uAim: [hero.aimX, hero.aimZ, recoil, 0],
      uRing: [round.centerX, round.centerZ, round.radius, horizon],
      uNext: [round.nextX, round.nextZ, round.nextRadius, saturate(outside + 0.3)],
      uImpact: [
        (hero.sourceX * c + hero.sourceZ * s) / length,
        (hero.sourceZ * c - hero.sourceX * s) / length,
        reduced ? hit * 0.35 : hit,
        reduced ? 0 : round.elapsed / 60,
      ],
    });
  };
}
