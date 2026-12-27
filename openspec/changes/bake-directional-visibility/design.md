# Design

## Projection and storage

Use one optional Light3D.bakedShadow texture on an upward-facing directional source per view. The direction toward the light has positive Y. Project a point onto the horizontal plane as XZ − Y × light.XZ / light.Y. A vertically stacked, linear RGBA8 material texture uses layer zero as a centered page directory and all subsequent layers as depth tiles. An empty page or a missing sample transmits sunlight. The generator allocates only touched pages. Configured texel size and depth units cover different world scales. Do the raster work once, before play.

Each uploaded layer has an even side N divisible by 32, from 32 to 2048. Use floor(projected / (30 × bakedTexelSize)) + N / 2 for directory coordinates. Directory RGB bytes hold tile column, row and layer (zero layer means empty). Each stored tile covers 30 × 30 interior samples plus one halo on all four sides. Adjacent pairs along X share one RGBA8 texel (16 × 32 texels per tile). RG and BA are unsigned little-endian 16-bit heights. Zero is empty. The decoded height is (code − 32768) × bakedHeightUnit. Bottom-up coordinates increase in world X and Z. Sample centers are at integer coordinates plus 0.5. The halo permits bilinear comparisons without crossing into unrelated tiles.

## Lighting

Use depth comparison before filtering. Resolve the chosen light by its identity. Only receivers of that direct light participate. Fade between static and live visibility once, including when the view reduces the live shadow weight. A disabled live map still permits baked visibility. A view that disables all shadows bypasses both. Keep the ordinary light shader and resource footprint for projects without a field. Texture ownership and retirement use the existing asset loader. Reuse the same data across instanced meshes and cameras.

## Trade-offs

The field models fixed opaque structure and a fixed direction. A change in either requires a rebake. The project chooses which fixed geometry to include. Moving objects cast live shadows and can receive both representations. Compare outdoor, doorway, room, and roof samples at multiple distances.
