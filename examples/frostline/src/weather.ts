import type { EntityId } from "@takten/ecs";
import { defineShader, PostShader, setUniforms, shaderHandle } from "@takten/render";
import { type Models, saturate } from "./models";

const snowNoise = `float hash21(vec2 p) {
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
`;
const valleySnow = defineShader({
  name: "ValleySnow",
  uniforms: { uWeather: "vec2" },
  fragment: `
${snowNoise}
vec4 effect(vec2 uv) {
  vec3 rgb=source(uv).rgb;
  float t=uWeather.x;
  float outside=uWeather.y;
  vec2 edge=abs(uv-.5)*2.;
  float rim=smoothstep(.61,1.,max(edge.x,edge.y));
  float snow=flakes(uv*vec2(52.,30.),t*1.7);
  float gust=noise(uv*3.+vec2(t*.3,-t*.17));
  vec3 fog=vec3(.8,.86,1.);
  rgb=mix(rgb,fog,(.02+.07*outside)*gust+snow*.32);
  rgb=mix(rgb,vec3(.54,.16,.94),outside*rim*(.17+.12*gust));
  return vec4(rgb,1.);
}`,
});
export function valleyWeather({ world, assets }: Models, camera: EntityId) {
  world.add(camera, PostShader, { shader: shaderHandle(assets, valleySnow) });
  return (step: number, outside: number) =>
    setUniforms(world, camera, PostShader, valleySnow, {
      uWeather: [step / 60, saturate(outside)],
    });
}
