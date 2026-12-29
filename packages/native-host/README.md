# `@takten/native-host`

Pure-Rust native desktop host (`libtakten_native.{dylib,so,dll}`) for Takten games.
Provides windowing, high-refresh presentation, batched input/gamepad/IME polling, `wgpu` rendering over Takten's existing `.wgsl.ts` shaders, and pure-Rust software audio mixing (zero authored C/C++).

## Modules

- `src/lib.rs` — `Host` state container (drop order: `gpu` / `wgpu::Surface` drops before `window`, which drops before `_sdl`).
- `src/abi.rs` — Flat C ABI v9. Each pointer-taking entry point documents the caller’s obligations under `# Safety`.
- `src/gpu.rs` — `wgpu` 31.0.1 device, surface, shader pipelines, texture cache, dynamic buffers, batched draw submission, scissor clipping, and RGBA readback.
- `src/gpu/spatial.rs` — resident meshes, materials and probes, instanced animation, directional shadows, HDR color and compositing into the current 2D target.
- `src/gpu/spatial/shadows.rs` — per-camera depth layers for point and spot lights. The host reuses the submitted mesh, palette and material buffers. Whole-layer wgpu copies preserve the static depth only where a moving caster overlaps it.
- `src/gpu/spatial/inspection.rs` — submitted shadow counters and opt-in linear pixel comparisons.
- `src/gpu/spatial/decals.rs` — prepares projected color and normal pages for opaque and masked receivers.
- `src/gpu/spatial/outlines.rs` — replays selected index ranges into a depth-aware style mask and propagates the nearest contour.
- `src/gpu/spatial/post.rs` — validates camera passes, reuses intermediate textures and composites into the current destination.
- `src/input.rs` — SDL3 event draining into caller-owned `[kind, a, b, c]` quadruples + UTF-8 text buffer, gamepad lifecycle tracking, clipboard, and IME area.
- `src/audio.rs` — Pure-Rust stereo `f32` software mixer (`cpal` 0.18.2 + `symphonia` 0.6.1 for WAV/PCM/OGG/Vorbis/MP3) reports missing devices and stream startup failures through `tn_audio_init`.
- `src/audio/effects.rs` uses `dsp-core` 0.1.1 for stereo bus filters and linked peak compression. Both use the existing `libm` dependency and process samples without allocation.

## C ABI v9

### Window, lifecycle, and errors

- `tn_abi_version() -> u32` returns `9`. The platform checks it before resolving the remaining symbols. Rebuild the host together with the renderer and platform.
- `tn_init(width: u32, height: u32, title_cstr: *const c_char, present_mode: u32, out_err_ptr: *mut u8, out_err_cap: usize) -> *mut Host`
  - `present_mode`: `0 = Fifo`, `1 = Immediate/AutoNoVsync`, `2 = Mailbox`.
  - Returns `null` on failure with a UTF-8 diagnostic in `out_err_ptr` (explicit adapter/surface failure reporting, never silent black window).
- `tn_last_error(host: *const Host, out_ptr: *mut u8, out_cap: usize) -> usize`
- `tn_window_info(host: *const Host, out_f32_5: *mut f32)` — writes `[pixel_w, pixel_h, logical_w, logical_h, refresh_hz]`.
- `tn_set_title(host: *mut Host, title_cstr: *const c_char)`
- `tn_set_fullscreen(host: *mut Host, fullscreen: u32)`
- `tn_set_present_mode(host: *mut Host, present_mode: u32)`
- `tn_free(host: *mut Host)`

### Input, IME, and clipboard

- `tn_poll_events(host: *mut Host, out_i32: *mut i32, max_events: u32, text_buf: *mut u8, text_cap: usize) -> u32`
  - 4 `i32` words per event: `[kind, a, b, c]`:
    - `1` = Quit `(0, 0, 0)`
    - `2` = KeyDown `(scancode, repeat, mods)`
    - `3` = KeyUp `(scancode, 0, mods)`
    - `4` = MouseMotion `(x*100, y*100, 0)` or `(dx*100, dy*100, 1)` in relative mode
    - `5` = MouseButton `(signed_button, x*100, y*100)` with a positive SDL button for down and a negative one for up
    - `6` = MouseWheel `(dx*100, dy*100, 0)` in CSS pixels, positive right/down
    - `7` = Resized `(pixel_w, pixel_h, 0)`
    - `8` = Focus `(focused, 0, 0)`
    - `9` = TextInput `(text_offset, byte_len, 0)`
    - `10` = GamepadAxis `(pad_id, axis, i16_val)`
    - `11` = GamepadButton `(pad_id, button, down)`
    - `12` = GamepadConnected `(pad_id, connected, 0)`
- `tn_set_relative_mouse_mode(host: *mut Host, enabled: u32) -> u32` returns `1` on success and `0` on failure.
- `tn_set_text_input(host: *mut Host, active: u32, x: i32, y: i32, w: i32, h: i32)`
- `tn_clipboard_get(host: *const Host, out_ptr: *mut u8, out_cap: usize) -> usize`
- `tn_clipboard_set(host: *mut Host, text_cstr: *const c_char)`

### Rendering

- `tn_register_shader(host: *mut Host, id: u32, wgsl_ptr: *const u8, wgsl_len: usize, flags: u32) -> i32`
  - Bit 1 selects additive blending, bit 2 selects SDF text and shapes, bit 3 selects custom GLSL, and bits 4 and 5 select multiply and screen blending. Standard vertices occupy 48 bytes and SDF vertices occupy 120.
- `tn_prepare_spatial(host: *mut Host, program: u32, wgsl_ptr: *const u8, wgsl_len: usize, modes: u32) -> i32` creates pipelines during loading. Register program 0 first with all seven bits set, followed by the game's surface programs. Bit 0 enables opaque and masked output. Bits 1–6 select normal, additive, multiply, screen, erase and subtract blending. An opaque surface cannot sample its own color or depth attachment.
- `tn_prepare_spatial_post(host: *mut Host, pass: u32, source: *const u8, len: usize, tables: *const u8, table_len: usize) -> i32` prepares one UTF-8 program after spatial program 0. Lengths are in bytes.
  - WGSL passes are 1 for depth of field, 2–4 for Bloom prefilter, downsample and upsample, 5 for FXAA, 6–8 for SMAA edges, weights and blend, 9 for pixelation, 10 for chromatic aberration, 11 for CRT and 12 for a display transform. Only pass 7 takes tables, a 160 × 80 RG8 area texture followed by a 64 × 16 R8 search texture (26,624 bytes).
  - IDs starting at 16 register game GLSL post shaders. The initial composite comes from spatial program 0. Its separate group 1 uses slots 5–8 for source, depth, sampler and silhouette, 16–17 for Bloom and LUT. The other passes may use slot 8 for weights and 18 for their sampler. Group 2 provides either the outline inputs or the SMAA tables.
- `tn_upload_spatial_mesh(host: *mut Host, mesh: u32, vertices_ptr: *const u8, vertices_len: usize, indices_ptr: *const u8, indices_len: usize, layout: u32) -> i32` uploads indexed triangles once. Lengths are in bytes. Use little-endian `u32` indices and interleaved vertices.
  - The 36-byte vertex contains position and normal as two `f32x3`, UV as `f32x2`, and linear RGBA as `unorm8x4`.
  - Append optional attributes in bit order. Bit 0 adds `u16x4` joints and `unorm16x4` weights. Bit 1 adds three `f32x2` UVs for emissive, metallic-roughness and occlusion. Bit 2 adds two `f32x3` deltas for terrain position and normal.
  - Bit 3 adds an `f32` height above the plant root. Bit 4 adds an `f32` opacity that overrides the packed alpha in color, depth and outline passes. Native model packets mark it with `floatAlpha: true` for four-channel glTF vertex colors stored as floats or normalized 16-bit integers.
- `tn_upload_spatial_indices(host: *mut Host, mesh: u32, source: u32, indices_ptr: *const u8, indices_len: usize) -> i32` creates an independent mesh with the source's vertex buffer and layout. Supply a fresh mesh ID and little-endian `u32` triangles. The length is in bytes. Destroy either mesh first. The final owner releases the vertices.
- `tn_destroy_spatial_mesh(host: *mut Host, mesh: u32)`
- `tn_upload_spatial_probes(host: *mut Host, id: u32, data: *const u8, byte_len: usize) -> i32` installs immutable `vec4f` rows under a fresh nonzero handle. Up to eight volumes with 4096 samples of 111 rows each fit in one buffer. Upload once per distinct set of coefficient sources.
- `tn_destroy_spatial_probes(host: *mut Host, id: u32)` retires the handle. The last submitted view retains the data for readback until the next frame.
- `tn_dispose_spatial(host: *mut Host)` releases spatial pipelines, mesh buffers, bind groups and view attachments. Textures belong to the shared texture registry.
- `tn_upload_texture(host: *mut Host, tex_id: u32, rgba_ptr: *const u8, byte_len: usize, width: u32, height: u32, linear: u32, layers: u32, mip_levels: u32) -> i32` accepts packed RGBA8. Set `layers` to zero for 2D images or the layer count for arrays.
  - Use `mip_levels = 1` for a single level, or pass the number of levels baked into a model. Store levels from largest to smallest with all layers contiguous at each level. Halve both dimensions with integer division to a minimum of one.
  - Use `mip_levels = 0` after spatial preparation to generate the full chain on upload. The host filters sRGB colors in linear light and treats array layers as independent data channels. Sprite bindings always use level zero.
  - Decoded images used by a surface program's map or detail input get a cached, bottom-up view with straight alpha. Updates invalidate this view. Prepacked color and layer data already use the shader's UV origin.
- `tn_upload_image_bytes(host: *mut Host, tex_id: u32, bytes_ptr: *const u8, bytes_len: usize, linear: u32, premultiply: u32, crop_x: u32, crop_y: u32, crop_w: u32, crop_h: u32, out_wh_u32_2: *mut u32) -> i32` decodes an image and optionally writes the uploaded width and height. Set both crop dimensions to zero to upload the full image.
- `tn_create_render_target(host: *mut Host, tex_id: u32, width: u32, height: u32) -> i32`
- `tn_destroy_texture(host: *mut Host, tex_id: u32)`
- `tn_submit_frame(host: *mut Host, clear_r: f32, clear_g: f32, clear_b: f32, clear_a: f32, ubo_ptr: *const u8, ubo_len: usize, vtx_ptr: *const u8, vtx_len: usize, idx_ptr: *const u8, idx_len: usize, cmds_ptr: *const u32, cmd_count: u32, canvas_width: u32, canvas_height: u32) -> i32`
  - Submit the canvas dimensions in pixels after the device ratio cap. The host composites the complete canvas, including UI and split views, to the window. Readback uses the submitted canvas size.
  - Each command occupies six `u32` words, starting with its kind and padding unused arguments with zeros.
    - `0` = draw indexed `(shader_id, tex_id, first_index, index_count, vertex_offset_or_flags)`
    - `1` = scissor `(x, y, w, h)`
    - `2` = clear scissor
    - `3` = select globals `(byte_offset)`
    - `4` = viewport `(x, y, w, h)`
    - `5` = custom values `(byte_offset, map_id)`
    - `6` = render target `(tex_id, clear_rgba, clear)`
    - `7` = begin spatial view `(camera_byte_offset, x, y, w, h)` in physical pixels
    - `8` = draw spatial instances `(mesh, first_instance, count, material_byte_offset, flags)`
    - `9` = end spatial view `(palette, styles, spans, jump, 0)` and restore 2D viewport, scissor and uniform bindings. Use zeros for an empty selection.
    - `10` = local shadows `(first_face_byte_offset, face_count | force_full << 31, point_face_count | point_size << 16, camera_id, world_generation)`
    - `11` = spatial probe buffer `(id)`. Handle zero selects the empty buffer.
    - `12` = retain a held offscreen camera `(camera_id, world_generation)`. Put all such records before the first render command. A successful batch retires local depth for each camera it neither renders nor holds. Shared HDR and depth attachments serve refreshed views only. The final color texture has an independent lifetime.
  - A spatial camera may emit 10 and then 11 immediately after 7. Both are optional. Assign a stable nonzero camera ID per world, entity generation, seat and destination. Advance the generation after a timeline reset. Each 256-byte face slot starts with camera words 0–43, then three light-space rows and `(cot_half_fov, near, far, 0)`, followed by four `u32` values for the light entity, domain, face and authored layer. Camera word 43 stores the light count in the lower 27 bits. The host reserves bit 28 for surface inspection and bit 27 for its geometric sample. Bits 29–31 select lighting metadata, grading and silhouette flags.
  - Place all point faces first in +X, −X, +Y, −Y, +Z, −Z order, then spot faces (index 6). The two `texture_depth_2d_array` bindings at group 1 slots 10 and 11 start at layer zero independently. Point sides are 128, 256 or 512 pixels, with twice that size for spots. Four high-quality points use 24 MiB of Depth32Float plus at most 24 MiB of static depth. The read-only probe buffer uses slot 12.
  - Draw flags pack blend in bits 0–2, sun casting in bit 3, shadow-only in bit 4, scene color and depth reads in bits 5–6, stationary local casting in bit 7 and one bit per submitted face above that. Local casters pack the low 16 entity bits above the five layout bits and the high 14 bits plus domain above the two instance flags, as exact integer-valued floats. Material word 42 stores the number of custom `vec4` rows. All programs export `shadowVertex`, `localShadowVertex` and `shadowFragment` and can use group 0, 2 and 3 when drawing depth.
  - Mesh IDs below `0x80000000` refer to resident meshes. A set high bit identifies a transient mesh in the frame buffer. The low 31 bits give the word offset of a two-word header (base vertex, index count) between 36-byte vertices and local `u32` triangle indices. Base vertex counts whole vertices from the start of the buffer.
  - Material word 43 describes coverage dependencies. Bit 0 proves constant coverage with a zero cutoff, allowing the built-in depth program. Bit 1 marks a camera-independent coverage program. Zero retains the full set of managed shader inputs. A shadow cutaway always uses the camera. Material words 44 and 45 give the optional first camera-relative translation row and its first instance. XYZ hold the translation. W is zero for full coverage or the signed near/far LOD coverage threshold.
  - Material word 46 optionally points to a `vec4u` of decal reference row, reference count, weather row and foliage row. Camera metadata row 1 ZW holds the decal page table row and layer count. Group 1 slot 13 binds those pages. The weather field uses 902 rows. The four foliage rows hold motion, mask, wind and origin. The last two words give the optional RG8 contact field row and `first_z | row_count << 16`, with 512 bytes per scanline. Material word 47 is reserved for probe coordinate residuals. For built-in particles, bit 5 of the flags at word 21 adds a row at material row 12 for sheet columns, rows, frame and blending.
  - The outline palette starts at the given 16-byte row. Each style takes two rows, `(linear_rgb, width_pixels)` and `(opacity, occluded_opacity, 0, 0)`. Each following span is `(instance, one_based_style, first_index, index_count)`. The initial jump is the largest power of two at most the ceiling of the maximum width.
  - When camera bit 30 is set, append two rows after the lights, before the optional lighting metadata. They contain `(exposure, contrast, saturation, tone_curve)` and `(linear_tint_rgb, post_row)`. A nonzero `post_row` points to a 256-byte aligned block in 16-byte units. Words 0–21 hold Bloom, display reader and lens values. Words 22–23 point to the grade and post rows. Words 24–36 hold Bloom tint and intensity, vignette color and strength, LUT origin, size and strength, and vignette radius.
  - Post words 40–47 give LUT texture ID, Bloom levels and divisor, AA (0 off, 1 FXAA, 2 SMAA), shader ID, uniform byte offset, map ID and lens enable. Words 48–52 describe the composite and up to four readers. Word 53 counts the readers. Each stage stores its pass ID shifted left four bits (13 for the game shader) plus flags for color (1), vignette (2), vignette first (4) and final sRGB transfer (8).
  - After transparency, the camera applies depth of field using reversed depth, HDR Bloom, combined exposure and one tone curve. It adds outlines to premultiplied linear color and applies ordered display effects. Only the last display stage encodes sRGB. AA precedes 2D overlays. A LUT occupies an untrimmed horizontal strip of `n² × n` texels with blue slices and red increasing along X.
  - Spatial views share the frame buffer passed through `ubo_ptr`. Cameras and materials start at 256-byte boundaries. A 64-byte instance contains three affine rows followed by material and palette offsets in 16-byte units, the vertex layout and a flag word. Bit 0 enables shadow reception. Bit 1 adds visible opaque and masked fragments to a shared outline mask. Bone palettes contain three affine rows per joint and can be shared across cameras within a frame.
  - Returns `0` for a presented surface, `1` for quit, `2` for offscreen work only (possibly empty), or a negative error (`tn_last_error`). A skipped swapchain still publishes offscreen outputs. Only a presented frame supports surface readback.
- `tn_readback_rgba(host: *mut Host, out_ptr: *mut u8, out_cap: usize, out_w_h: *mut u32) -> i32`
- `tn_readback_png(host: *mut Host, out_ptr: *mut u8, out_cap: usize) -> i32` returns the PNG length, or the negative required length for a short buffer.
- `tn_spatial_target_bytes(host: *mut Host, out: *mut f64, capacity: usize) -> i32` writes three byte counts for resident spatial color attachments including post, outlines, the scaled canvas and decal pages, depth attachments including the sun, and local shadows including held layers and static copies. A fourth double receives resident image bytes including mips, material conversions and AA tables. A fifth double reports the scaled canvas share of color bytes. Capacity counts doubles. Shared targets count once. Sizes cover texture contents at the requested dimensions and formats.
- `tn_spatial_shadow_stats(host: *mut Host, camera_offset: u32, out: *mut u32, capacity: usize) -> i32` fills 17 words. The first word is the face count. Nine masks follow in order for final depth reuse, static draws, dynamic draws, copies, cold faces, projection changes, static changes, dynamic changes and resource changes. Six counters report static draws, dynamic draws, triangles, resident depth bytes, copied bytes and face uniform bytes. The final mask identifies faces with resident static copies. With capacity for 18 words, the last word counts this view's decal conversion and mip draws.
- `tn_readback_spatial_sample(host: *mut Host, camera_offset: u32, light_index: u32, x: u32, y: u32, out: *mut u8, capacity: usize) -> i32` takes a byte capacity of at least 24. It writes three 8-byte RGBA16Float texels at a physical view-local pixel, measured from the top left. Samples show the submitted lighting, the selected light switched off, and that light with its shadow lookup bypassed. The light table lists globals first, followed by points and spots. Pass `0xffffffff` for just the original color and two zero texels.
  - With at least 33 bytes, one opaque pass at the selected pixel writes the world shading normal and positive view depth as a fourth RGBA16Float texel. Byte 32 holds flags for surface present (1), receives shadows (2), unlit (4) and custom material (8). Both queries take the camera byte offset and return 0 on success, 1 for a view absent from the last submission or a negative error code.
  - With at least 42 bytes, a second opaque pass writes another RGBA16Float texel at byte 33. RG holds the signed octahedral coordinates of the geometric world normal. B holds the high 11 bits of the positive float32 depth fraction and A holds the low 12 bits minus 2048. Byte 41 holds the exponent. The platform returns the exact depth in element 12 and the geometric normal in elements 14–16.

### Text

- `tn_font_load(host: *mut Host, alias_cstr: *const c_char, bytes_ptr: *const u8, bytes_len: usize, out_family_ptr: *mut u8, out_family_cap: usize) -> i32` returns the number of UTF-8 family bytes written. An alias for one static face selects its actual weight.
- `tn_text_measure(host: *mut Host, family_cstr: *const c_char, weight: u32, italic: u32, size_px: f32, text_ptr: *const u8, text_len: usize, out_f32_3: *mut f32) -> i32` writes advance, ascent and descent in pixels.
- `tn_glyph_raster(host: *mut Host, family_cstr: *const c_char, weight: u32, italic: u32, size_px: f32, outline_px: f32, text_ptr: *const u8, text_len: usize, out_f32_8: *mut f32) -> i32` writes `[u0, v0, u1, v1, left, top, width, height]`.
- `tn_text_atlas_generation(host: *const Host) -> u32`

### Audio

- `tn_audio_init(host: *mut Host) -> i32`
- `tn_audio_load_bytes(host: *mut Host, sound_id: u32, bytes_ptr: *const u8, bytes_len: usize) -> i32`
- `tn_audio_sound_duration(host: *const Host, sound_id: u32) -> f32` returns seconds or `-1` for an unloaded sound.
- `tn_audio_drain_finished_voices(host: *mut Host, out_u32: *mut u32, max_count: u32) -> u32` returns the number of naturally completed voice IDs written.
- `tn_audio_set_bus_parent(host: *mut Host, bus_id: u32, parent_id: u32)` requires `parent_id < bus_id < 256`. Bus zero is the master.
- `tn_audio_unload(host: *mut Host, sound_id: u32)`
- `tn_audio_play(host: *mut Host, voice_id: u32, sound_id: u32, bus_id: u32, volume: f32, pan: f32, pitch: f32, loop_flag: u32, fade_sec: f32, from_sec: f32, loop_start_sec: f32, end_sec: f32) -> i32` initializes the position and playback bounds under the same mixer lock. A nonpositive end selects the full buffer.
- `tn_audio_set_voice(host: *mut Host, voice_id: u32, volume: f32, pan: f32, pitch: f32, seconds: f32)`
- `tn_audio_stop_voice(host: *mut Host, voice_id: u32, fade_sec: f32, delay_sec: f32)`
- `tn_audio_seek_voice(host: *mut Host, voice_id: u32, seconds: f32)`
- `tn_audio_voice_pos(host: *const Host, voice_id: u32) -> f32`
- `tn_audio_set_bus_gain(host: *mut Host, bus_id: u32, gain: f32, seconds: f32)`
- `tn_audio_set_bus_effects(host: *mut Host, bus_id: u32, effects: *const f32, len: usize, seconds: f32) -> i32` takes a count of floats. Each effect occupies five floats. A low-pass or high-pass filter uses `[1 or 2, frequency_hz, resonance_db, 0, 0]`. A compressor uses `[3, threshold_db, ratio, attack_seconds, release_seconds]`.
- `tn_audio_set_suspended(host: *mut Host, suspended: u32)`

## Build & Test

```bash
cargo test
cargo build --release
```

Requires SDL3 development headers/libraries discovered via `pkg-config sdl3` (e.g. `brew install sdl3` on macOS). The shader integration test uses Bun to generate the actual native WGSL programs and validates them with wgpu's Naga dependency.
