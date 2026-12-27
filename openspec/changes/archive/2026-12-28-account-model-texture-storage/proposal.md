# Proposal

## Why

Models with several material maps can exhaust the device budget even when their textures fit. The loader multiplies the decoded size of every image by the number of glTF texture entries.

## What Changes

- Charge the device estimate for each independently stored model texture and its actual mip chain.
- Count each shared vertex and index buffer once with the storage layout of the selected backend, including WebGPU integer expansion and alignment.
- Pack vertex streams with different component types separately so an integer color attribute cannot double the upload of a floating-point mesh.
- Keep source and staging limits active during decode. Reject an oversized candidate before publication or GPU upload and release its reservations.

## Capabilities

### New Capabilities

### Modified Capabilities

- `module-content-assets` defines how model residency accounts for shared image storage, separate allocations and overlapping generations.

## Impact

The change affects model compilation in `@takten/media` and admission in `@takten/render-pixi` on WebGL2 and WebGPU. Existing projects use the same descriptor and residency settings.
