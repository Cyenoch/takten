// Particle rows are two aligned vectors. Identity and expiry remain integers even past 2^24.
export const particlesWGSL = `
struct Particle {
  position:vec3f, id:u32,
  velocity:vec3f, expires:u32,
}
struct Step {
  count:u32, tick:u32, births:u32, first:u32,
  retired:u32, received:u32, lifetime:u32, seed:u32,
}
struct Config {
  shape:vec4f,
  launch:vec4f,
  forces:array<vec4f,16>,
}
@group(0) @binding(0) var<storage,read_write> rows:array<Particle>;
@group(0) @binding(1) var<uniform> step:Step;
@group(0) @binding(2) var<uniform> config:Config;
@group(0) @binding(3) var<storage,read> events:array<Particle>;
@group(0) @binding(4) var<storage,read_write> compacted:array<Particle>;
@group(0) @binding(5) var<storage,read_write> occupancy:array<u32>;

fn roll(seed:u32, lane:u32)->f32 {
  var h = (seed ^ ((lane + 1u) * 0x9e3779b9u)) * 0x85ebca6bu;
  h = (h ^ (h >> 13u)) * 0xc2b2ae35u;
  return f32(h ^ (h >> 16u)) / 4294967296.0;
}

@compute @workgroup_size(256)
fn spawn(@builtin(global_invocation_id) gid:vec3u) {
  let i = gid.x;
  if (i >= step.births) { return; }
  let id = step.first + i;
  let seed = step.seed ^ id;
  var p = vec3f(0);
  var v = vec3f(0,1,0);
  if (i < step.received) {
    let source = events[i];
    p = source.position;
    v = source.velocity * config.launch.z;
  } else {
    let a = roll(seed,0u);
    let b = roll(seed,1u);
    if (config.shape.w == 1.0) {
      p = (vec3f(a,b,roll(seed,2u)) * 2.0 - 1.0) * config.shape.xyz;
    } else if (config.shape.w >= 2.0) {
      let y = 1.0 - a * config.shape.y;
      let h = sqrt(max(0.0,1.0-y*y));
      let angle = 6.28318530718 * b;
      v = vec3f(h*cos(angle),y,h*sin(angle));
      p = v * config.shape.x;
    }
    v *= config.launch.x;
  }
  rows[step.count - step.retired + i] = Particle(p,id,v,step.tick + step.lifetime);
  if (i==0u) { occupancy[0] = step.count - step.retired + step.births; }
}

@compute @workgroup_size(256)
fn advance(@builtin(global_invocation_id) gid:vec3u) {
  if (gid.x >= step.count) { return; }
  let row = rows[gid.x];
  var p = row.position;
  var v = row.velocity;
  const dt = 1.0 / 60.0;
  for (var i = 0u; i < u32(config.launch.y); i++) {
    let f = config.forces[i];
    switch u32(f.w) {
      case 0u: { p += v * dt; }
      case 1u: { v += f.xyz * dt; }
      case 2u: { v *= f.x; }
      case 3u: { if (length(p)>0.0) { v -= normalize(p)*f.x*dt; } }
      case 4u: { p = vec3f(p.x*f.x + p.z*f.y, p.y, p.z*f.x - p.x*f.y); }
      case 5u: {
        if (length(p)>0.0) { p = normalize(p)*f.x; }
        else { p = vec3f(f.x,0,0); }
      }
      default: {}
    }
  }
  rows[gid.x] = Particle(p,row.id,v,row.expires);
}

// One workgroup scans at most 256 contiguous intervals of at most 256 rows.
// The shared device need not enable Three's optional subgroup feature.
var<workgroup> sums:array<u32,256>;
@compute @workgroup_size(256)
fn compact(@builtin(local_invocation_index) lane:u32) {
  let span = (step.count + 255u) / 256u;
  let start = lane * span;
  let stop = min(start + span,step.count);
  var live = 0u;
  for (var i = start; i < stop; i++) {
    live += select(0u,1u,rows[i].expires > step.tick);
  }
  sums[lane] = live;
  workgroupBarrier();
  for (var distance=1u; distance<256u; distance*=2u) {
    var extra = 0u;
    if (lane>=distance) { extra = sums[lane-distance]; }
    workgroupBarrier();
    sums[lane] += extra;
    workgroupBarrier();
  }
  if (lane == 255u) { occupancy[0] = sums[lane] + step.births; }
  var destination = sums[lane] - live;
  for (var i = start; i < stop; i++) {
    if (rows[i].expires > step.tick) {
      compacted[destination] = rows[i];
      destination++;
    }
  }
}
`;

// Keep the actual f32 depth and the full u32 identity. r188 BitonicSort only
// exchanges scalar min/max and cannot carry the row through a tied comparison.
export const orderWGSL = `
struct Particle {
  position:vec3f, id:u32,
  velocity:vec3f, expires:u32,
}
struct View {
  camera:mat4x4f, projection:mat4x4f, diameter:f32, count:u32, nearNdc:f32, origin:vec3f,
}
@group(0) @binding(0) var<storage,read> rows:array<Particle>;
@group(0) @binding(1) var<uniform> view:View;
@group(0) @binding(2) var<storage,read_write> order:array<vec4u>;
@group(0) @binding(3) var<storage,read_write> draw:array<atomic<u32>>;
@group(0) @binding(4) var<uniform> stage:vec2u;

@compute @workgroup_size(256)
fn cull(@builtin(global_invocation_id) gid:vec3u) {
  let i = gid.x;
  if (i >= arrayLength(&order)) { return; }
  var key = vec4u(0u,0xffffffffu,0u,0u);
  if (i < view.count) {
    let row = rows[i];
    let eye = view.camera * vec4f(row.position+view.origin,1);
    let clip = view.projection * eye;
    let halfSize = 0.5 * view.diameter * abs(vec2f(view.projection[0].x,view.projection[1].y));
    if (clip.z >= view.nearNdc*clip.w && clip.z <= clip.w && all(abs(clip.xy) <= vec2f(clip.w)+halfSize)) {
      key = vec4u(bitcast<u32>(-eye.z),row.id,i,1u);
      atomicAdd(&draw[1],1u);
    }
  }
  order[i] = key;
}

fn before(a:vec4u,b:vec4u)->bool {
  return a.x>b.x || (a.x==b.x && a.y<b.y);
}
var<workgroup> block:array<vec4u,256>;
@compute @workgroup_size(256)
fn sortBlock(@builtin(global_invocation_id) gid:vec3u,@builtin(local_invocation_index) lane:u32) {
  block[lane] = order[gid.x];
  workgroupBarrier();
  for (var width = stage.x; width <= max(256u,stage.x); width *= 2u) {
    for (var stride = min(128u,width/2u); stride>0u; stride/=2u) {
      let peer = lane ^ stride;
      let a = block[lane];
      let b = block[peer];
      let forward = (gid.x & width) == 0u;
      let exchange = ((peer>lane) == forward) == before(b,a);
      workgroupBarrier();
      if (exchange) { block[lane] = b; }
      workgroupBarrier();
    }
  }
  order[gid.x] = block[lane];
}

@compute @workgroup_size(256)
fn merge(@builtin(global_invocation_id) gid:vec3u) {
  let i = gid.x;
  let peer = i ^ stage.y;
  if (i>=peer) { return; }
  let a = order[i];
  let b = order[peer];
  if (((i & stage.x) == 0u) == before(b,a)) {
    order[i] = b;
    order[peer] = a;
  }
}
`;
