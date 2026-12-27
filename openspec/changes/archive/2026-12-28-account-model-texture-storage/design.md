# Design

## Context

`@takten/media` reads each PNG or JPEG header at build time. The version 1 descriptor carries their total decoded RGBA8 size. Only the resolved material bindings identify which textures the renderer uploads.

## Goals / Non-Goals

Use the same model texture accounting for admission, upload and diagnostics on WebGL2 and WebGPU. Preserve the source representation of vertex attributes while avoiding duplicate uploads. Per-instance state and frame transfer limits have separate accounting.

## Decisions

- Three.js groups interleaved vertex buffers by component type. A primitive with float positions and normalized integer colors can therefore upload the same full stride twice. Use glTF Transform's separate vertex layout for models with mixed primitives, including those without a quantization extension. Doing this during compilation keeps conversion work off the game thread. The media cache key includes the compiler source, so subsequent builds repack existing projects.
- `@takten/render-pixi` reserves the declared buffers and decoded images against the source and staging limits before part I/O. It checks the decoded total and verifies the dimensions of each bound image against its texture.
- Measure shared geometry by the attribute or interleaved buffer that Three uploads. Include index alignment and widening of integer attributes on WebGPU. Animation tracks stay in the source budget.
- Register the loader before opening the renderer so queued readers can wait for it. Resolve the connected backend at image decode and again at publication. A device can fail during parsing or while an editor reload is in flight.
- Keep references to the narrow integer arrays that Three can replace on WebGPU upload. Restore the original arrays before measuring and drawing on WebGL2. Three binds widened joints as integer inputs, but its WebGL skinning shader expects a floating-point vector. Update shared sizes in place so held clones, admission, transfers and the ledger agree.
- Use the texture owners that `shareModelTextures` selects after Three.js applies UV transforms and color roles. `bytesOf` already measures each owner's format and mip levels for the resource ledger. Reconstructing those choices from a list of image dimensions would duplicate the material loader and count unused bindings.
- Check the complete device estimate against live revisions before publishing to `@takten/assets`. Reserve device bytes and retire staging together. Release only the amounts acquired by that revision. Registry readers retain the reservation across device recreation. All work runs in presentation loading, outside simulation and the frame loop.

## Risks / Trade-offs

The device limit can reject a candidate after decoding. Source and staging limits bound this work, and the loader disposes rejected resources before upload. The estimate covers geometry attributes and bound images shared by the model. It includes streams that a particular material can leave unused on WebGPU. Renderer-generated targets, per-instance state and driver overhead have separate lifetimes.
