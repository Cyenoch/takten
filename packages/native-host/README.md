# `@takten/native-host`

Pure-Rust native desktop host (`libtakten_native.{dylib,so,dll}`) for Takten games.
Provides windowing, high-refresh presentation, batched input/gamepad/IME polling, `wgpu` rendering over Takten's existing `.wgsl.ts` shaders, and pure-Rust software audio mixing (zero authored C/C++).

## Modules

- `src/lib.rs` — `Host` state container (drop order: `gpu` / `wgpu::Surface` drops before `window`, which drops before `_sdl`).
- `src/abi.rs` — Flat C ABI v3 (`#[unsafe(no_mangle)] pub extern "C" fn tn_*`).
- `src/gpu.rs` — `wgpu` 31.0.1 device, surface, shader pipelines, texture cache, dynamic buffers, batched draw submission, scissor clipping, and RGBA readback.
- `src/input.rs` — SDL3 event draining into caller-owned `[kind, a, b, c]` quadruples + UTF-8 text buffer, gamepad lifecycle tracking, clipboard, and IME area.
- `src/audio.rs` — Pure-Rust stereo `f32` software mixer (`cpal` 0.18.2 + `symphonia` 0.6.1 for WAV/PCM/OGG/Vorbis/MP3) with graceful silent fallback when no output device exists.

## C ABI v3

### Window, lifecycle, and errors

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
    - `4` = MouseMotion `(x*100, y*100, 0)`
    - `5` = MouseButton `(button, down, clicks)`
    - `6` = MouseWheel `(dx*100, dy*100, 0)`
    - `7` = Resized `(pixel_w, pixel_h, 0)`
    - `8` = Focus `(focused, 0, 0)`
    - `9` = TextInput `(text_offset, byte_len, 0)`
    - `10` = GamepadAxis `(pad_id, axis, i16_val)`
    - `11` = GamepadButton `(pad_id, button, down)`
    - `12` = GamepadConnected `(pad_id, connected, 0)`
- `tn_set_text_input(host: *mut Host, active: u32, x: i32, y: i32, w: i32, h: i32)`
- `tn_clipboard_get(host: *const Host, out_ptr: *mut u8, out_cap: usize) -> usize`
- `tn_clipboard_set(host: *mut Host, text_cstr: *const c_char)`

### Rendering

- `tn_register_shader(host: *mut Host, id: u32, wgsl_ptr: *const u8, wgsl_len: usize, flags: u32) -> i32`
  - `flags` bit 0 (`1`): flashing (`aFlash @location(4)`, 64-byte vertex stride; otherwise 48-byte stride).
  - `flags` bit 1 (`2`): additive blend (`One + One`; otherwise premultiplied alpha `One + OneMinusSrcAlpha`).
- `tn_upload_texture(host: *mut Host, tex_id: u32, rgba_ptr: *const u8, width: u32, height: u32, linear: u32) -> i32`
- `tn_destroy_texture(host: *mut Host, tex_id: u32)`
- `tn_submit_frame(host: *mut Host, clear_r: f32, clear_g: f32, clear_b: f32, clear_a: f32, ubo_ptr: *const u8, ubo_len: usize, vtx_ptr: *const u8, vtx_len: usize, idx_ptr: *const u8, idx_len: usize, cmds_ptr: *const u32, cmd_count: u32) -> i32`
  - Each command is 6 `u32` words: `[kind, shader_id, tex_id, first_index, index_count, vertex_offset_or_flags]`:
    - `0` = draw indexed
    - `1` = scissor `(x, y, w, h)`
    - `2` = clear scissor
  - Returns `0` = ok, `1` = quit requested, `< 0` = error (`tn_last_error`).
- `tn_readback_rgba(host: *mut Host, out_ptr: *mut u8, out_cap: usize, out_w_h: *mut u32) -> i32`

### Audio

- `tn_audio_init(host: *mut Host) -> i32`
- `tn_audio_load_bytes(host: *mut Host, sound_id: u32, bytes_ptr: *const u8, bytes_len: usize, is_stream: u32) -> i32`
- `tn_audio_unload(host: *mut Host, sound_id: u32)`
- `tn_audio_play(host: *mut Host, voice_id: u32, sound_id: u32, bus_id: u32, volume: f32, pan: f32, pitch: f32, loop_flag: u32, fade_sec: f32, from_sec: f32, loop_start_sec: f32, end_sec: f32) -> i32` initializes the position and playback bounds under the same mixer lock. A nonpositive end selects the full buffer.
- `tn_audio_set_voice(host: *mut Host, voice_id: u32, volume: f32, pan: f32, pitch: f32, seconds: f32)`
- `tn_audio_stop_voice(host: *mut Host, voice_id: u32, fade_sec: f32, delay_sec: f32)`
- `tn_audio_seek_voice(host: *mut Host, voice_id: u32, seconds: f32)`
- `tn_audio_voice_pos(host: *const Host, voice_id: u32) -> f32`
- `tn_audio_set_bus_gain(host: *mut Host, bus_id: u32, gain: f32, seconds: f32)`
- `tn_audio_set_suspended(host: *mut Host, suspended: u32)`

## Build & Test

```bash
cargo test
cargo build --release
```

Requires SDL3 development headers/libraries discovered via `pkg-config sdl3` (e.g. `brew install sdl3` on macOS).
