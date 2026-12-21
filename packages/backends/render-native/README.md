# @takten/render-native

Native `wgpu` render backend for `@takten/render` driving `libtakten_native.{dylib,so,dll}` with one batched submission per frame.

- Zero `pixi.js` and zero DOM dependencies.
- Executes Takten's existing `batchWgsl` shader verbatim via Naga (Metal / DX12 / Vulkan).
- Preallocated typed-array vertex, index, uniform, and draw-command buffers with zero steady-state allocations.
