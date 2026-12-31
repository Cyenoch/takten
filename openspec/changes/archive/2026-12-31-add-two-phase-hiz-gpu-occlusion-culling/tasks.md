## 1. Unified `(minZ, maxZ)` Hi-Z Pyramid & WebGPU Two-Phase Occlusion

- [x] 1.1 Extend the Hi-Z depth pyramid builder in `packages/backends/render-pixi/src/three/` to emit farthest-Z (`R32F`) or dual `(minZ, maxZ)` (`RG32F` when paired with Hi-Z SSR) with odd-dimension conservative reduction and reversed-Z/standard-Z parity.
- [x] 1.2 Implement WebGPU Phase 1 & Phase 2 compute culling (`boundsBuffer`, `visibilityHistory` bitset, near-plane guard, `2x2` mip selection, atomic `drawIndexedIndirect` compaction) for opaque chunks, `BatchedMesh`, and instanced batches; report occluded counts in frame diagnostics.
- [x] 1.3 Add WebGPU tests verifying occluded behind-wall objects skip rendering without CPU readback stalls and instant camera cuts render newly revealed geometry on frame 0 with zero popping.

## 2. WebGL2 Zero-Stall Conservative Occlusion & Shadow-Caster Culling

- [x] 2.1 Implement the zero-GC `128x72` coarse software Hi-Z occluder rasterizer for tagged large occluders and terrain tiles on WebGL2 (with camera-cut safety and zero GL stalls).
- [x] 2.2 Cull shadow casters against the light-space receiver volume in `three/casters.ts` at WebGL2 and WebGPU shadow submission. Verify off-screen casters that project onto visible receivers and rejection of unreachable casters with the shadow pixel checks.
- [x] 2.3 Add cross-backend unit and visual parity tests confirming zero false occlusion of partially visible, near-plane, displaced, or skinned meshes; run `bun run check` and `bun run test`.

The project owner accepted the last verification item on the strength of the targeted runs in [verification.md](verification.md). Workspace-wide checks run separately on the integrated revision.
