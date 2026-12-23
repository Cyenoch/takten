import type { FluidFieldPlan } from "@takten/particles";

export function tracerShader(volume: boolean) {
  return `
struct Particle {
  position:vec3f, id:u32,
  velocity:vec3f, expires:u32,
}
@group(0) @binding(0) var<storage,read_write> rows:array<Particle>;
@group(0) @binding(1) var speeds:texture_${volume ? "3d" : "2d"}<f32>;

fn flow(cell:vec3i)->vec3f {
  let extent=vec3u(textureDimensions(speeds)${volume ? "" : ",1u"});
  if(any(cell<vec3i(0)) || any(cell>=vec3i(extent))){return vec3f(0);}
  return textureLoad(speeds,cell${volume ? "" : ".xy"},0).xyz;
}

@compute @workgroup_size(64)
fn trace(@builtin(global_invocation_id) id:vec3u){
  if(id.x>=arrayLength(&rows)){return;}
  let pos=rows[id.x].position;
  let p=vec3f(${volume ? "pos" : "pos.xy,0"});
  let cell=vec3i(floor(p+0.5));
  let plus=flow(cell);
  let minus=vec3f(flow(cell-vec3i(1,0,0)).x,flow(cell-vec3i(0,1,0)).y,${volume ? "flow(cell-vec3i(0,0,1)).z" : "0.0"});
  let distance=mix(minus,plus,fract(p+0.5));
  rows[id.x].position=pos+distance;
  rows[id.x].velocity=distance*60.0;
}
`;
}

/** The velocity and material planes have the same layout as createFluidField2D. */
export function fluidShader(plan: FluidFieldPlan) {
  const { width, height, depth, cells, dissipation, buoyancy } = plan;
  const dimension = depth === 1 ? "2d" : "3d";
  const coords = depth === 1 ? "cell.xy" : "cell";
  return `
const W = ${width}u;
const H = ${height}u;
const Slice = W * H;
const N = ${cells}u;
const keep = f32(${1 - dissipation});
const buoyancy = f32(${buoyancy});

struct Source {
  centerRadius: vec4f,
  speed: vec4f,
  pigment: vec4f,
}
@group(0) @binding(0) var<uniform> source: Source;
@group(0) @binding(1) var<storage,read> faces: array<u32>;
@group(0) @binding(2) var<storage,read_write> state: array<vec4f>;
@group(0) @binding(3) var<storage,read_write> moved: array<vec4f>;
@group(0) @binding(4) var<storage,read> pressure: array<f32>;
@group(0) @binding(5) var<storage,read_write> result: array<f32>;
@group(0) @binding(6) var speeds: texture_storage_${dimension}<rgba16float,write>;
@group(0) @binding(7) var pigment: texture_storage_${dimension}<rgba16float,write>;

fn locationOf(i:u32) -> vec3u {
  return vec3u(i%W, (i/W)%H, i/Slice);
}

fn offset(v:f32, stride:u32, mask:u32) -> i32 {
  if(v < 0.0 && (mask & 1u)!=0u){return -i32(stride);}
  if(v > 0.0 && (mask & 2u)!=0u){return i32(stride);}
  return 0;
}

fn fluidIndex(i:u32, delta:i32) -> u32 {
  let neighbor=u32(i32(i)+delta);
  return select(i,neighbor,faces[neighbor]!=0u);
}

fn plane(i:u32, x:i32, y:i32, uv:vec2f, base:u32) -> vec4f {
  let a=mix(state[base+i],state[base+fluidIndex(i,x)],uv.x);
  let b=mix(state[base+fluidIndex(i,y)],state[base+fluidIndex(i,x+y)],uv.x);
  return mix(a,b,uv.y);
}

@compute @workgroup_size(64)
fn advect(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;
  if(i>=N || faces[i]==0u){return;}
  let mask=faces[i];
  var minus=vec3f(0);
  if((mask&1u)!=0u){minus.x=state[i-1u].x;}
  if((mask&4u)!=0u){minus.y=state[i-W].y;}
  if((mask&16u)!=0u){minus.z=state[i-Slice].z;}
  let back=-0.5*(minus+state[i].xyz);
  let f=min(abs(back),vec3f(1));
  let x=offset(back.x,1u,mask);
  let y=offset(back.y,W,mask>>2u);
  var speed=plane(i,x,y,f.xy,0u);
  var paint=plane(i,x,y,f.xy,N);
  ${
    depth === 1
      ? ""
      : `
  let z=offset(back.z,Slice,mask>>4u);
  let adjacent=fluidIndex(i,z);
  speed=mix(speed,plane(adjacent,x,y,f.xy,0u),f.z);
  paint=mix(paint,plane(adjacent,x,y,f.xy,N),f.z);`
  }
  let delta=vec3f(locationOf(i))-source.centerRadius.xyz;
  let radius=source.centerRadius.w;
  let weight=max(0.0,1.0-dot(delta,delta)/max(0.000001,radius*radius));
  let color=min(vec3f(1),keep*paint.xyz+weight*source.pigment.xyz);
  let force=weight*source.speed.xyz+vec3f(0,buoyancy*color.y,0);
  let velocity=clamp(keep*speed.xyz+force,vec3f(-1),vec3f(1));
  moved[i]=vec4f(select(vec3f(0),velocity,(vec3u(mask)&vec3u(2,8,32))!=vec3u(0)),0);
  moved[N+i]=vec4f(color,max(color.x,max(color.y,color.z)));
}

@compute @workgroup_size(64)
fn divergence(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;
  if(i>=N){return;}
  let mask=faces[i];
  var div=dot(moved[i].xyz,vec3f(1));
  if((mask&1u)!=0u){div-=moved[i-1u].x;}
  if((mask&4u)!=0u){div-=moved[i-W].y;}
  if((mask&16u)!=0u){div-=moved[i-Slice].z;}
  state[i].w=div;
  result[i]=0.0;
}

@compute @workgroup_size(64)
fn solve(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;
  if(i>=N){return;}
  let mask=faces[i];
  var sum=0.0;
  if((mask&1u)!=0u){sum+=pressure[i-1u];}
  if((mask&2u)!=0u){sum+=pressure[i+1u];}
  if((mask&4u)!=0u){sum+=pressure[i-W];}
  if((mask&8u)!=0u){sum+=pressure[i+W];}
  if((mask&16u)!=0u){sum+=pressure[i-Slice];}
  if((mask&32u)!=0u){sum+=pressure[i+Slice];}
  let count=countOneBits(mask&63u);
  result[i]=select(0.0,(sum-state[i].w)/f32(max(count,1u)),count>0u);
}

@compute @workgroup_size(64)
fn project(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;
  if(i>=N){return;}
  let mask=faces[i];
  var v=moved[i].xyz;
  if((mask&2u)!=0u){v.x-=pressure[i+1u]-pressure[i];}
  if((mask&8u)!=0u){v.y-=pressure[i+W]-pressure[i];}
  if((mask&32u)!=0u){v.z-=pressure[i+Slice]-pressure[i];}
  state[i]=vec4f(v,state[i].w);
  state[N+i]=moved[N+i];
  let cell=locationOf(i);
  textureStore(speeds,${coords},state[i]);
  textureStore(pigment,${coords},state[N+i]);
}
`;
}
