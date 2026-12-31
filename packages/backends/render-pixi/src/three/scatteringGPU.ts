import { Vector2, type RenderTarget } from "three";
import {
  NodeMaterial,
  QuadMesh,
  type LightsNode,
  type Node,
  type NodeBuilder,
  type WebGPURenderer,
} from "three/webgpu";
import {
  context,
  float,
  Fn,
  output,
  outputStruct,
  normalView,
  positionView,
  positionViewDirection,
  screenCoordinate,
  texture,
  textureMatrix,
  uniform,
  uniformTexture,
  uv,
  vec3,
  vec4,
  wgslFn,
} from "three/tsl";
import { filterProfile, type ScatterFilter, type ScatteringInputs } from "./scattering";
import { geometryGPU } from "./visibilityGPU";

export function installScatteringGPU(material: NodeMaterial, profile: ScatteringInputs) {
  const { color, map } = profile;
  const strength = map
    ? texture(map, textureMatrix(map).mul(vec3(uv(), 1)).xy).r.oneMinus()
    : float(1);
  const tint = uniform(color).mul(strength).toVar();
  const data = profile.mode === "thin" ? { tkScatter: tint } : { tkDiffuse: { tint, profile } };
  material.contextNode = material.contextNode ? context(material.contextNode, data) : context(data);
}

export function setupScatteringGPU(builder: NodeBuilder) {
  const lighting = builder.context as {
    tkScatter?: Node<"vec3">;
    tkDiffuse?: { tint: Node<"vec3">; profile: ScatteringInputs };
    tkDiffusePass?: boolean;
    backdrop: Node<"vec3">;
    backdropAlpha: Node<"vec3">;
  };
  // Sample thickness before the divergent local light loops.
  lighting.tkScatter?.toStack();
  if (!lighting.tkDiffuse || lighting.tkDiffusePass) return;
  const { tint, profile } = lighting.tkDiffuse;
  const blurred = uniformTexture().load(screenCoordinate);
  const empty = blurred.value;
  // A mirror has no diffusion pass. Returning undefined would retain the last view's texture.
  blurred.onObjectUpdate(() => profile.value ?? empty);
  const valid = blurred.a
    .greaterThan(0)
    .and(blurred.a.add(positionView.z).abs().lessThan(uniform(profile.radius)));
  // r188 classifies material.backdropNode as transparent. Mix only in the lighting
  // context, where LightsNode combines totalDiffuse before specular, clearcoat and fog.
  lighting.backdrop = blurred.rgb;
  lighting.backdropAlpha = valid.select(tint, vec3(0));
}

export function transmitBacklight(
  builder: NodeBuilder,
  direction: Node<"vec3">,
  radiance: Node<"vec3">,
) {
  const { tkScatter, reflectedLight } = builder.context as {
    tkScatter?: Node<"vec3">;
    reflectedLight: { directDiffuse: Node<"vec3"> };
  };
  if (!tkScatter) return;
  const half = direction.add(normalView.mul(0.15)).normalize();
  const facing = positionViewDirection.dot(half.negate()).clamp();
  const back = normalView.dot(direction).negate().clamp();
  reflectedLight.directDiffuse.addAssign(
    radiance.mul(tkScatter).mul(
      facing
        .pow(4)
        .add(0.05)
        .mul(back)
        .mul(1 / Math.PI),
    ),
  );
}

export function scatterFilterGPU(renderer: WebGPURenderer): ScatterFilter<RenderTarget> {
  const filter = wgslFn<Record<string, Node>>(`
fn tkDiffuseScatter(pixel:vec2f,
    profile:texture_2d<f32>,source:texture_2d<f32>,
    projection:vec2f,vertical:f32)->vec4f {
  let p=vec2i(pixel);
  let size=vec2i(textureDimensions(source,0));
  let surface=textureLoad(source,p,0);
  let scattering=textureLoad(profile,p,0);
  let n=normalize(scattering.xyz);
  let radius=scattering.a;
  let pixels=min(f32(max(size.x,size.y)),radius*projection.x/select(1.0,surface.a,projection.y==0.0));
  var sum=vec3f(0);
  var weights=vec3f(0);
  for (var i=-4;i<=4;i++) {
    let x=f32(i)*0.25;
    let offset=i32(round(x*pixels));
    let q=p+select(vec2i(offset,0),vec2i(0,offset),vertical>0.0);
    if (any(q<vec2i(0)) || any(q>=size)) {continue;}
    let tap=textureLoad(source,q,0);
    if (tap.a<=0.0 || abs(tap.a-surface.a)>=radius) {continue;}
    let other=normalize(textureLoad(profile,q,0).xyz);
    let w=smoothstep(0.5,0.95,dot(n,other))*(1.0-smoothstep(0.5,1.0,abs(tap.a-surface.a)/radius));
    let g=exp(-x*x*vec3f(60.0,8.0,2.0));
    let kernel=w*(g.x*vec3f(0.30,0.50,0.70)+g.y*vec3f(0.42,0.40,0.25)+g.z*vec3f(0.28,0.10,0.05));
    sum+=tap.rgb*kernel;
    weights+=kernel;
  }
  let blurred=sum/max(weights,vec3f(1e-6));
  return vec4f(blurred,surface.a);
}`);
  const inputs = {
    pixel: screenCoordinate,
    profile: uniformTexture(),
    source: uniformTexture(),
    projection: uniform(new Vector2()),
    vertical: uniform(0),
  };
  const material = Object.assign(new NodeMaterial(), filterProfile);
  material.name = "DiffuseScattering";
  material.fragmentNode = filter(inputs);
  const quad = new QuadMesh(material);
  const empty = inputs.source.value;
  return {
    material(source, radius) {
      if (!radius) return geometryGPU(renderer, source, false, undefined, "occluder");
      const material = (source as NodeMaterial).clone();
      material.fog = false;
      material.contextNode = context(material.contextNode!, { tkDiffusePass: true });
      const diffuse = Fn((builder) => {
        const { lightsNode } = builder as NodeBuilder & { lightsNode: LightsNode };
        return lightsNode.totalDiffuseNode;
      })();
      // Depend on the shaded output so r188 evaluates the lighting stack before reading totalDiffuse.
      // Only opaque and cutout materials reach this pass. Coverage also scales their diffuse energy.
      material.outputNode = outputStruct(
        vec4(diffuse.mul(output.a), positionView.z.negate()),
        vec4(normalView, uniform(radius)),
      );
      return material;
    },
    draw({ source, horizontal, vertical }, projection) {
      try {
        inputs.profile.value = source.textures[1]!;
        inputs.projection.value.copy(projection);
        inputs.source.value = source.texture;
        inputs.vertical.value = 0;
        renderer.setRenderTarget(horizontal);
        quad.render(renderer);
        inputs.source.value = horizontal.texture;
        inputs.vertical.value = 1;
        renderer.setRenderTarget(vertical);
        quad.render(renderer);
      } finally {
        inputs.profile.value = inputs.source.value = empty;
      }
    },
    dispose: () => material.dispose(),
  };
}
