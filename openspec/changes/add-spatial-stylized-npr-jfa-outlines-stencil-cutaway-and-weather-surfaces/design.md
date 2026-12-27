# Design: Stencil Cutaway, JFA Outlines, Stylized Toon PBR, and Surface Weather

## Context

In `packages/backends/render-pixi/src/three/cutaway.ts:132-139`, `Cutaway3D.mode: "stencil"` currently fails unconditionally because `SpatialDevice` allocates `picture.linear` without a stencil buffer. Meanwhile, `Surface3D` lacks a stylized toon mode, selection/silhouette outlines, occluded X-ray rendering, and global weather surface modulation.

## Goals / Non-Goals

- **Goals**:
  - Enable lazy hardware depth-stencil (`DEPTH24_STENCIL8` / `depth24plus-stencil8`) for true `Cutaway3D.mode: "stencil"` and `Silhouette3D` X-ray passes.
  - Implement Jump Flood Algorithm (JFA) arbitrary-width antialiased `Outline3D` plus optional depth-normal stylized ink edges.
  - Add `Surface3D.kind: "toon"` integrated with all Takten lighting, shadows, and post-processing.
  - Add `WeatherSurface3D` porosity wetness, upward raindrop ripples, and world-up snow/dust accumulation.
- **Non-Goals**:
  - Precipitation particle emitters (handled by `@takten/particles`) or procedural snow-depth heightfield deformation.

## Architecture & Decisions

### 1. Hardware Depth-Stencil Attachment & Stencil Cutaway / X-Ray (`device.ts`, `cutaway.ts`)

- Partition stencil bits cleanly across subsystems so features never collide:
  - Bits `0..3` (`0x0F`): `Cutaway3D` stencil mask (written by screen-space circle/shape proxy pass or focus volume before cutaway receivers draw with `stencilFunc: NotEqualStencilFunc`).
  - Bit `4` (`0x10`): `Silhouette3D` visible-actor write (normal actor draw writes `0x10` where depth passes; subsequent X-ray pass draws occluded fragments with `depthFunc: GreaterDepth`, `depthWrite: false`, `stencilFunc: NotEqualStencilFunc, ref: 0x10` so transparent/multi-part self-occluding limbs never double-blend!).
  - Bit `6` (`0x40`): Separable SSS mask (`add-visibility-bitmask-ssil-bent-normals-and-sss`).
- Allocate `stencilBuffer: true` on `picture.linear` (and `picture.opaque` when needed) lazily only when a view contains an active stencil cutaway, `Silhouette3D`, or separable SSS material — zero extra VRAM when unused.

### 2. Jump Flood Algorithm (JFA) `Outline3D` & Depth-Normal Edge Ink

For a narrow black edge, `Model3D.edgeShadow` and `Primitive3D.edgeShadow` select a simpler fixed-radius filter. In the browser backend, use one normalized byte alongside the existing depth-normal output. Render the same alpha test, deformation, clipping and depth test as the visible surface. Preserve normal, roughness and metalness precision. Resolve in the existing color conversion pass by darkening pixels immediately outside the union of the marked parts. Compare depths so an opaque foreground remains untouched. At a two-pixel radius this avoids a separate scene render and the downsample and blur targets in Three's general outline effect. The native backend can emit coverage with opaque color when it already has readable depth. Keep equipment in the same mask as the actor and exclude blended materials. Selection, camera state, gameplay lighting and the HUD use their ordinary paths.

- Define `Outline3D` in `packages/features/graphics3d/src/components.ts`:
  - `color: u32(0xffe066)`, `widthPixels: f32(4)`, `opacity: f32(1)`, `occludedOpacity: f32(0.35)`, `priority: i32(0)`.
- JFA pipeline (active only when `>= 1` visible `Outline3D` exists in the view, pooled `RG16F` / `RGBA16F` ping-pong targets tracked in `PhysicalResourceLedger`):
  1. **Seed Pass**: Render outlined entities into a seed buffer (`RGBA16F` storing `(seedPixelX, seedPixelY, colorPaletteIndex, depthVisFlag)` — initialized to `(-1e4, -1e4, 0, 0)` where empty; depth-tested against opaque depth to tag visible vs occluded outline segments cleanly!).
  2. **Jump Flood Passes**: Compute `maxWidth = ceil(max(widthPixels))` across active outlines, start `step = nextPow2(maxWidth) / 2`, iterate `step /= 2` down to `1` (`ceil(log2(maxWidth))` passes — e.g., only 3 passes for an 8px outline, 4 passes for a 16px outline!). Each pixel inspects its 3x3 neighborhood at stride `step` and retains the seed minimizing squared Euclidean pixel distance (strictly in `precision highp float;` pixel coordinates — NEVER normalized `[0..1]` UV in 8-bit targets!).
  3. **Resolve Pass**: Compute `dist = length(fragCoord.xy - seed.xy)`. For interior pixels (`dist == 0`), skip; for exterior pixels, compute smooth antialiased coverage `1.0 - smoothstep(width - 0.75, width + 0.75, dist)` and composite outline color over the post-tone-mapped display buffer (or linear HDR buffer if glowing outlines are wanted with Bloom!).
- **Depth-Normal Stylized Ink Edges** (opt-in view pass): Roberts-Cross / Sobel operator over view-space linear depth + view-space normal from the shared prepass, modulating the depth threshold by `1.0 + grazingBoost * pow(1.0 - abs(dot(N, V)), 3.0)` so oblique floors never turn black!

### 3. Stylized Toon / Ramp PBR (`Surface3D.kind: "toon"`)

- Extend `Surface3D` with `"toon"` kind and optional toon parameters (`rampMap`, `toonSteps`, `shadowTint`, `specularStep`, `rimColor`, `rimPower`, `hairAnisotropy`).
- Built directly atop Three.js lit material hooks (`MeshStandardMaterial` isolated `onBeforeCompile` on WebGL2; TSL `lightingModel` on WebGPU) so CSM shadows, Clustered Forward+ local lights, decals, cutaway, fog, and tone mapping work identically without maintaining a forked lighting backend!
- Replace smooth `NdotL` with smoothstep-antialiased stepped ramp (`fwidth`-aware step edge so toon shadow boundaries stay crisp and flicker-free without aliasing!) and optional Kajiya-Kay shifted-tangent specular band (`dot(T_shifted, H)`) for stylized hair.

### 4. Global Dynamic Surface Weather (`WeatherSurface3D`)

- Define `WeatherSurface3D` (camera/scene component): `wetness: f32(0)`, `rainRipples: f32(0)`, `snow: f32(0)`, `snowColor: u32(0xf0f5ff)`, `snowSlopeStart: f32(0.55)`, `snowSlopeEnd: f32(0.8)`, `puddleNoiseScale: f32(0.25)`.
- Material opt-out flag `weatherMask` (`f32(1)` default, `0` for interior-protected meshes or UI props; automatically attenuated inside closed `Interior3D` volumes!).
- **Wetness physics**:
  - Porosity factor `porosity = (1.0 - metalness) * clamp((roughness - 0.2) / 0.8, 0.0, 1.0)`.
  - Darken dielectric diffuse albedo smoothly (`albedo = mix(albedo, albedo * albedo * 0.55 + albedo * 0.15, wetness * porosity)`) while lowering roughness toward `0.06..0.15` in puddles (`worldNormal.y > 0.85`).
  - Perturb upward-facing puddle normals with procedural expanding concentric raindrop ring normals (`rainRipples > 0`, evaluated in `highp` world XZ).
- **Snow accumulation**:
  - Compute `snowMask = smoothstep(snowSlopeStart, snowSlopeEnd, worldNormal.y) * snow * weatherMask`, modulated by noise/AO crevices so snow settles naturally on exposed upward surfaces and blends albedo, roughness (`~0.65`), and subtle normal softening.

## Risks / Trade-offs

- **Stencil buffer compatibility on mobile WebGL2**: `DEPTH24_STENCIL8` is guaranteed core in WebGL2 and `depth24plus-stencil8` is core in WebGPU. Note that in WebGL2, a combined depth-stencil renderbuffer cannot be directly sampled as a `DepthTexture` unless allocated as `DEPTH24_STENCIL8` texture (`UNSIGNED_INT_24_8`), which WebGL2 core natively supports (`gl.DEPTH24_STENCIL8` texture storage)! Verify depth-read + stencil-test compatibility on both backends in tests.
- **JFA seed buffer bandwidth**: For narrow outlines (`<= 16 px`), running JFA at full resolution with `RG16F` + tiny `R8` ID/color index keeps memory under 6 MB at 1080p and takes <0.3 ms.
