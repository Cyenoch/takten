# Design

## Scene ownership

Keep the complete scene for editing and ownership. During a synchronous
submission, including preparation, borrow a reusable, ordered list of visible roots.
Three can then walk that list for every pass. Visibility already includes
off-camera casters. Preserve the existing helper and inspector path, where
callbacks may add or remove roots. Restore ownership even on a skipped draw,
renderer error or device retirement. Both initialized Three r188 backends
gather the scene synchronously with the installed drawing pipeline. Detach
the temporary sky and restore all roots before waiting for shader completion.

## Light data

Three r188 selects WebGL programs by the counts of point, spot and shadow
lights. Its WebGPU light node uses a data array for local lights. Use the
existing tier limits on both backends. In WebGL, pack ordinary local lights
in view space and use the installed Three physical-lighting functions in
the fragment shader. Keep shadowed lights in the normal Three shadow path.
An inactive light costs no shadow map, texture unit or per-light draw.

The scene provides current light data even when a material is shared between
different cameras, a prewarm scene and the active scene. The view supplies
the active counts. Reusing a uniform table requires checking the counts
before reading any old entries. Unlit and custom materials keep their own
shading. The existing panorama and cascade requirements remain independent.

## Alternatives and evidence

An offline variant list derived solely from models misses scene settings and
pass state. In a controlled run, 217 extra lobby links had no draw users by
first aim. Reserving the full number of shadow samplers also increased the
cost of a full-screen receiver and competed with decals for texture units.
Limiting the change to unshadowed data preserves real map counts and avoids
those speculative allocations. Measure both cold and warm runs because a
new shadow configuration can still require a link.
