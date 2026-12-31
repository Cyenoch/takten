export const occlusionWGSL = `
struct View {
  projectionView: mat4x4f,
  size: vec2u,
  count: u32,
  reversed: u32,
  lastLevel: u32,
  paired: u32,
  previousWord: u32,
  nextWord: u32,
}
struct Bounds {
  low: vec3f, instances: u32,
  high: vec3f, members: u32,
  elements: u32, first: u32, previous: u32, pad: u32,
}
struct Draw {
  elements: u32, instances: atomic<u32>, first: u32, baseVertex: i32, firstInstance: u32,
}
struct Queue { count: atomic<u32>, slots: array<u32> }
struct Counters {
  skipped: atomic<u32>, members: atomic<u32>, early: atomic<u32>, revealed: atomic<u32>,
}
@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var<storage, read> bounds: array<Bounds>;
@group(0) @binding(2) var<storage, read_write> history: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read_write> draws: array<Draw>;
@group(0) @binding(4) var<storage, read_write> stats: Counters;
@group(0) @binding(5) var<storage, read_write> candidates: Queue;
@group(0) @binding(6) var<storage, read_write> dispatch: array<atomic<u32>>;
@group(0) @binding(7) var odd: texture_2d<f32>;
@group(0) @binding(8) var even: texture_2d<f32>;

fn previous(row: Bounds) -> bool {
  if (row.previous == 0xffffffffu) { return true; }
  let word = atomicLoad(&history[view.previousWord + (row.previous >> 5u)]);
  return (word & (1u << (row.previous & 31u))) != 0u;
}

fn corner(row: Bounds, i: u32) -> vec4f {
  let upper = (vec3u(i) & vec3u(1u, 2u, 4u)) != vec3u(0u);
  return view.projectionView * vec4f(select(row.low, row.high, upper), 1.0);
}

fn inFrustum(row: Bounds) -> bool {
  var below = vec3<bool>(true);
  var above = vec3<bool>(true);
  for (var i = 0u; i < 8u; i++) {
    let p = corner(row, i);
    let margin = max(1.0, abs(p.w)) * 0.000002;
    below = select(vec3<bool>(false), below, p.xyz < vec3f(-p.w, -p.w, 0.0) - margin);
    above = select(vec3<bool>(false), above, p.xyz > vec3f(p.w + margin));
  }
  return !any(below) && !any(above);
}

// Geometry and material bindings fix each command's address. Zero instances skip
// the vertex stage. An accepted cluster keeps its instance attributes together.
fn emit(slot: u32, row: Bounds) {
  draws[slot].elements = row.elements;
  draws[slot].first = row.first;
  atomicAdd(&draws[slot].instances, row.instances);
}

@compute @workgroup_size(64)
fn phase1(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x;
  if (slot >= view.count) { return; }
  let row = bounds[slot];
  if (row.elements == 0u || !inFrustum(row)) { return; }
  // Compact the second dispatch on the GPU. Retest early draws too so that
  // new occlusion, including an approaching wall, can change the next frame.
  let at = atomicAdd(&candidates.count, 1u);
  candidates.slots[at] = slot;
  atomicMax(&dispatch[0], (at >> 6u) + 1u);
  if (previous(row)) {
    emit(slot, row);
    atomicAdd(&stats.early, 1u);
  }
}

fn farthest(cell: vec2u, level: u32) -> f32 {
  var depth: vec2f;
  if ((level & 1u) != 0u) {
    depth = textureLoad(odd, cell, i32(level) - 1).rg;
  } else {
    depth = textureLoad(even, cell, i32(level) - 2).rg;
  }
  return select(depth.r, depth.g, view.paired != 0u);
}

fn hidden(row: Bounds) -> bool {
  let reverse = view.reversed != 0u;
  var low = vec2f(1.0);
  var high = vec2f(0.0);
  var nearest = select(1.0, 0.0, reverse);
  for (var i = 0u; i < 8u; i++) {
    let clip = corner(row, i);
    if (clip.w <= 0.0 || select(clip.z <= 0.0, clip.z >= clip.w, reverse)) { return false; }
    let ndc = clip.xyz / clip.w;
    let uv = ndc.xy * vec2f(0.5, -0.5) + 0.5;
    low = min(low, uv);
    high = max(high, uv);
    nearest = select(min(nearest, ndc.z), max(nearest, ndc.z), reverse);
  }
  let size = vec2f(view.size);
  let rect = (saturate(high) - saturate(low)) * size;
  let span = max(1.0, max(rect.x, rect.y));
  var mip = u32(clamp(ceil(log2(span)) - 1.0, 1.0, f32(view.lastLevel)));
  // Alignment can turn a two-texel span into a three-cell footprint.
  // Widen before rounding to cover rasterizer subpixels and all MSAA samples.
  let guard = vec2f(0.0625) / size;
  var a: vec2u;
  var b: vec2u;
  loop {
    let cells = max(view.size >> vec2u(mip), vec2u(1u));
    a = min(vec2u(saturate(low - guard) * vec2f(cells)), cells - 1u);
    b = min(vec2u(saturate(high + guard) * vec2f(cells)), cells - 1u);
    if (all(b - a <= vec2u(1u)) || mip == view.lastLevel) { break; }
    mip++;
  }
  let d = vec4f(farthest(a, mip), farthest(vec2u(b.x, a.y), mip),
                farthest(vec2u(a.x, b.y), mip), farthest(b, mip));
  let epsilon = 0.000002;
  return select(all(d + epsilon < vec4f(nearest)), all(d - epsilon > vec4f(nearest)), reverse);
}

@compute @workgroup_size(64)
fn phase2(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= atomicLoad(&candidates.count)) { return; }
  let slot = candidates.slots[id.x];
  let row = bounds[slot];
  let early = previous(row);
  if (hidden(row)) {
    if (!early) {
      atomicAdd(&stats.skipped, 1u);
      atomicAdd(&stats.members, row.members);
    }
    return;
  }
  atomicOr(&history[view.nextWord + (slot >> 5u)], 1u << (slot & 31u));
  if (!early) {
    emit(slot, row);
    atomicAdd(&stats.revealed, 1u);
  }
}
`;
