# `@takten/native-host`

Pure-Rust native desktop host (`libtakten_native.{dylib,so,dll}`) for Takten games.
Provides windowing, high-refresh presentation, batched input/gamepad/IME polling, `wgpu` rendering over Takten's existing `.wgsl.ts` shaders, and pure-Rust software audio mixing (zero authored C/C++).

## Modules

- `src/lib.rs` — `Host` state container (drop order: `gpu` / `wgpu::Surface` drops before `window`, which drops before `_sdl`).
- `src/abi.rs` — Flat C ABI v4. Each pointer-taking entry point documents the caller’s obligations under `# Safety`.
- `src/gpu.rs` — `wgpu` 31.0.1 device, surface, shader pipelines, texture cache, dynamic buffers, batched draw submission, scissor clipping, and RGBA readback.
- `src/gpu/spatial.rs` — resident indexed meshes and material bindings, instanced animation, directional shadows, HDR color, per-camera depth, and compositing into the current 2D target.
- `src/input.rs` — SDL3 event draining into caller-owned `[kind, a, b, c]` quadruples + UTF-8 text buffer, gamepad lifecycle tracking, clipboard, and IME area.
- `src/audio.rs` — Pure-Rust stereo `f32` software mixer (`cpal` 0.18.2 + `symphonia` 0.6.1 for WAV/PCM/OGG/Vorbis/MP3) reports missing devices and stream startup failures through `tn_audio_init`.
- `src/audio/effects.rs` uses `dsp-core` 0.1.1 for stereo bus filters and linked peak compression. Both use the existing `libm` dependency and process samples without allocation.

## C ABI v4

### Window, lifecycle, and errors

- `tn_abi_version() -> u32` returns `4`.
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
- `tn_upload_spatial_mesh(host: *mut Host, mesh: u32, vertices_ptr: *const u8, vertices_len: usize, indices_ptr: *const u8, indices_len: usize, layout: u32) -> i32` uploads indexed triangles once. Lengths are in bytes. Use little-endian `u32` indices and interleaved vertices.
  - The 36-byte vertex contains position and normal as two `f32x3`, UV as `f32x2`, and linear RGBA as `unorm8x4`.
  - Append optional attributes in bit order. Bit 0 adds `u16x4` joints and `unorm16x4` weights. Bit 1 adds three `f32x2` UVs for emissive, metallic-roughness and occlusion. Bit 2 adds two `f32x3` deltas for terrain position and normal.
- `tn_destroy_spatial_mesh(host: *mut Host, mesh: u32)`
- `tn_dispose_spatial(host: *mut Host)` releases spatial pipelines, mesh buffers, bind groups and view attachments. Textures belong to the shared texture registry.
- `tn_upload_texture(host: *mut Host, tex_id: u32, rgba_ptr: *const u8, byte_len: usize, width: u32, height: u32, linear: u32, layers: u32, mip_levels: u32) -> i32` accepts packed RGBA8. Set `layers` to zero for 2D images or the layer count for arrays.
  - Use `mip_levels = 1` for a single level, or pass the number of levels baked into a model. Store levels from largest to smallest with all layers contiguous at each level. Halve both dimensions with integer division to a minimum of one.
  - Use `mip_levels = 0` after spatial preparation to generate the full chain on upload. The host filters sRGB colors in linear light and treats array layers as independent data channels. Sprite bindings always use level zero.
  - Decoded images used by a surface program's map or detail input get a cached, bottom-up view with straight alpha. Updates invalidate this view. Prepacked color and layer data already use the shader's UV origin.
- `tn_upload_image_bytes(host: *mut Host, tex_id: u32, bytes_ptr: *const u8, bytes_len: usize, linear: u32, premultiply: u32, crop_x: u32, crop_y: u32, crop_w: u32, crop_h: u32, out_wh_u32_2: *mut u32) -> i32` decodes an image and optionally writes the uploaded width and height. Set both crop dimensions to zero to upload the full image.
- `tn_create_render_target(host: *mut Host, tex_id: u32, width: u32, height: u32) -> i32`
- `tn_destroy_texture(host: *mut Host, tex_id: u32)`
- `tn_submit_frame(host: *mut Host, clear_r: f32, clear_g: f32, clear_b: f32, clear_a: f32, ubo_ptr: *const u8, ubo_len: usize, vtx_ptr: *const u8, vtx_len: usize, idx_ptr: *const u8, idx_len: usize, cmds_ptr: *const u32, cmd_count: u32) -> i32`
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
    - `9` = end spatial view and restore 2D viewport, scissor and uniform bindings
  - Mesh IDs below `0x80000000` refer to resident meshes. A set high bit identifies a transient mesh in the frame buffer. The low 31 bits give the word offset of a two-word header (base vertex, index count) between 36-byte vertices and local `u32` triangle indices. Base vertex counts whole vertices from the start of the buffer.
  - Spatial views share the frame buffer passed through `ubo_ptr`. Cameras and materials start at 256-byte boundaries. A 64-byte instance contains three affine rows followed by material and palette offsets in 16-byte units, the vertex layout and a flag word. Bit 0 enables shadow reception. Bit 1 adds visible opaque and masked fragments to a shared outline mask. Bone palettes contain three affine rows per joint and can be shared across cameras within a frame.
  - Returns `0` = ok, `1` = quit requested, `< 0` = error (`tn_last_error`).
- `tn_readback_rgba(host: *mut Host, out_ptr: *mut u8, out_cap: usize, out_w_h: *mut u32) -> i32`
- `tn_readback_png(host: *mut Host, out_ptr: *mut u8, out_cap: usize) -> i32` returns the PNG length, or the negative required length for a short buffer.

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

Requires SDL3 development headers/libraries discovered via `pkg-config sdl3` (e.g. `brew install sdl3` on macOS).
