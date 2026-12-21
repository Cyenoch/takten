//! Flat C ABI v2 exported as `libtakten_native.{dylib,so,dll}` for `bun:ffi`.

use std::ffi::CStr;
use std::os::raw::c_char;
use std::slice;

use wgpu::Color;

use crate::Host;
use crate::audio::AudioEngine;
use crate::gpu::GpuState;
use crate::input::{GamepadTracker, copy_utf8_truncated, poll_events, set_text_input};
use crate::media::CropRect;
use crate::text::TextEngine;

pub const TAKTEN_NATIVE_ABI_VERSION: u32 = 2;

#[unsafe(no_mangle)]
pub extern "C" fn tn_abi_version() -> u32 {
    TAKTEN_NATIVE_ABI_VERSION
}

fn write_error_buf(msg: &str, out_ptr: *mut u8, out_cap: usize) -> usize {
    if out_ptr.is_null() || out_cap == 0 {
        return 0;
    }
    let out = unsafe { slice::from_raw_parts_mut(out_ptr, out_cap) };
    let n = copy_utf8_truncated(msg, out);
    if n < out_cap {
        out[n] = 0;
    }
    n
}

fn cstr_to_str<'a>(ptr: *const c_char, fallback: &'a str) -> &'a str {
    if ptr.is_null() {
        return fallback;
    }
    unsafe { CStr::from_ptr(ptr) }.to_str().unwrap_or(fallback)
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_init(
    width: u32,
    height: u32,
    title_cstr: *const c_char,
    present_mode: u32,
    out_err_ptr: *mut u8,
    out_err_cap: usize,
) -> *mut Host {
    let title = cstr_to_str(title_cstr, "Takten");

    let sdl = match sdl3::init() {
        Ok(s) => s,
        Err(e) => {
            write_error_buf(&format!("sdl3::init failed: {e}"), out_err_ptr, out_err_cap);
            return std::ptr::null_mut();
        }
    };
    let video = match sdl.video() {
        Ok(v) => v,
        Err(e) => {
            write_error_buf(
                &format!("sdl3 video subsystem failed: {e}"),
                out_err_ptr,
                out_err_cap,
            );
            return std::ptr::null_mut();
        }
    };
    let mut builder = video.window(title, width.max(1), height.max(1));
    builder.resizable().high_pixel_density();
    #[cfg(target_os = "macos")]
    builder.metal_view();

    let window = match builder.build() {
        Ok(w) => w,
        Err(e) => {
            write_error_buf(
                &format!("sdl3 window creation failed: {e}"),
                out_err_ptr,
                out_err_cap,
            );
            return std::ptr::null_mut();
        }
    };
    let refresh_hz = window
        .display_mode()
        .map(|m| m.refresh_rate)
        .filter(|r| *r > 0.0)
        .unwrap_or(60.0);

    let event_pump = match sdl.event_pump() {
        Ok(ep) => ep,
        Err(e) => {
            write_error_buf(
                &format!("sdl3 event_pump failed: {e}"),
                out_err_ptr,
                out_err_cap,
            );
            return std::ptr::null_mut();
        }
    };
    let gamepads = GamepadTracker::new(sdl.gamepad().ok());

    let gpu = match GpuState::init(&window, present_mode) {
        Ok(g) => g,
        Err(e) => {
            write_error_buf(&e, out_err_ptr, out_err_cap);
            return std::ptr::null_mut();
        }
    };

    Box::into_raw(Box::new(Host {
        gpu,
        text: TextEngine::new(),
        audio: None,
        gamepads,
        event_pump,
        window,
        video,
        _sdl: sdl,
        quit_requested: false,
        resized: false,
        refresh_hz,
        last_error: String::new(),
    }))
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_last_error(host: *const Host, out_ptr: *mut u8, out_cap: usize) -> usize {
    if host.is_null() {
        return 0;
    }
    let host = unsafe { &*host };
    write_error_buf(&host.last_error, out_ptr, out_cap)
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_window_info(host: *const Host, out_f32_5: *mut f32) {
    if host.is_null() || out_f32_5.is_null() {
        return;
    }
    let host = unsafe { &*host };
    let out = unsafe { slice::from_raw_parts_mut(out_f32_5, 5) };
    let (pw, ph) = host.window.size_in_pixels();
    let (lw, lh) = host.window.size();
    out[0] = pw as f32;
    out[1] = ph as f32;
    out[2] = lw as f32;
    out[3] = lh as f32;
    out[4] = host.refresh_hz;
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_set_title(host: *mut Host, title_cstr: *const c_char) {
    if host.is_null() || title_cstr.is_null() {
        return;
    }
    let host = unsafe { &mut *host };
    if let Ok(title) = unsafe { CStr::from_ptr(title_cstr) }.to_str() {
        if let Err(e) = host.window.set_title(title) {
            host.set_error(format!("set_title failed: {e}"));
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_set_fullscreen(host: *mut Host, fullscreen: u32) {
    if host.is_null() {
        return;
    }
    let host = unsafe { &mut *host };
    if let Err(e) = host.window.set_fullscreen(fullscreen != 0) {
        host.set_error(format!("set_fullscreen failed: {e}"));
    } else {
        host.resized = true;
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_set_present_mode(host: *mut Host, present_mode: u32) {
    if host.is_null() {
        return;
    }
    let host = unsafe { &mut *host };
    host.gpu.set_present_mode(present_mode);
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_poll_events(
    host: *mut Host,
    out_i32: *mut i32,
    max_events: u32,
    text_buf: *mut u8,
    text_cap: usize,
) -> u32 {
    if host.is_null() {
        return 0;
    }
    let host = unsafe { &mut *host };
    let out = if out_i32.is_null() || max_events == 0 {
        &mut []
    } else {
        unsafe { slice::from_raw_parts_mut(out_i32, (max_events as usize) * 4) }
    };
    let text = if text_buf.is_null() || text_cap == 0 {
        &mut []
    } else {
        unsafe { slice::from_raw_parts_mut(text_buf, text_cap) }
    };
    poll_events(
        &mut host.event_pump,
        &host.window,
        &mut host.gamepads,
        out,
        max_events,
        text,
        &mut host.quit_requested,
        &mut host.resized,
    )
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_set_text_input(
    host: *mut Host,
    active: u32,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
) {
    if host.is_null() {
        return;
    }
    let host = unsafe { &mut *host };
    set_text_input(&host.video, &host.window, active != 0, x, y, w, h);
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_clipboard_get(host: *const Host, out_ptr: *mut u8, out_cap: usize) -> usize {
    if host.is_null() || out_ptr.is_null() || out_cap == 0 {
        return 0;
    }
    let host = unsafe { &*host };
    match host.video.clipboard().clipboard_text() {
        Ok(text) => {
            let out = unsafe { slice::from_raw_parts_mut(out_ptr, out_cap) };
            copy_utf8_truncated(&text, out)
        }
        Err(_) => 0,
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_clipboard_set(host: *mut Host, text_cstr: *const c_char) {
    if host.is_null() || text_cstr.is_null() {
        return;
    }
    let host = unsafe { &mut *host };
    if let Ok(text) = unsafe { CStr::from_ptr(text_cstr) }.to_str() {
        if let Err(e) = host.video.clipboard().set_clipboard_text(text) {
            host.set_error(format!("clipboard_set failed: {e}"));
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_register_shader(
    host: *mut Host,
    id: u32,
    wgsl_ptr: *const u8,
    wgsl_len: usize,
    flags: u32,
) -> i32 {
    if host.is_null() || wgsl_ptr.is_null() || wgsl_len == 0 {
        return -1;
    }
    let host = unsafe { &mut *host };
    let bytes = unsafe { slice::from_raw_parts(wgsl_ptr, wgsl_len) };
    let Ok(wgsl) = std::str::from_utf8(bytes) else {
        host.set_error(format!("shader {id} WGSL is not valid UTF-8"));
        return -2;
    };
    match host.gpu.register_shader(id, wgsl, flags) {
        Ok(()) => {
            host.clear_error();
            0
        }
        Err(e) => {
            host.set_error(e);
            -3
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_upload_texture(
    host: *mut Host,
    tex_id: u32,
    rgba_ptr: *const u8,
    width: u32,
    height: u32,
    linear: u32,
) -> i32 {
    if host.is_null() || rgba_ptr.is_null() || width == 0 || height == 0 {
        return -1;
    }
    let host = unsafe { &mut *host };
    let Some(byte_len) = (width as usize)
        .checked_mul(height as usize)
        .and_then(|p| p.checked_mul(4))
    else {
        host.set_error(format!("texture {tex_id} dimensions overflow"));
        return -2;
    };
    let rgba = unsafe { slice::from_raw_parts(rgba_ptr, byte_len) };
    match host.gpu.upload_texture(tex_id, rgba, width, height, linear != 0) {
        Ok(()) => {
            host.clear_error();
            0
        }
        Err(e) => {
            host.set_error(e);
            -3
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_create_render_target(
    host: *mut Host,
    tex_id: u32,
    width: u32,
    height: u32,
) -> i32 {
    if host.is_null() || width == 0 || height == 0 {
        return -1;
    }
    let host = unsafe { &mut *host };
    match host.gpu.create_render_target(tex_id, width, height) {
        Ok(()) => {
            host.clear_error();
            0
        }
        Err(e) => {
            host.set_error(e);
            -2
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_destroy_texture(host: *mut Host, tex_id: u32) {
    if host.is_null() {
        return;
    }
    let host = unsafe { &mut *host };
    host.gpu.destroy_texture(tex_id);
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_submit_frame(
    host: *mut Host,
    clear_r: f32,
    clear_g: f32,
    clear_b: f32,
    clear_a: f32,
    ubo_ptr: *const u8,
    ubo_len: usize,
    vtx_ptr: *const u8,
    vtx_len: usize,
    idx_ptr: *const u8,
    idx_len: usize,
    cmds_ptr: *const u32,
    cmd_count: u32,
) -> i32 {
    if host.is_null() {
        return -1;
    }
    let host = unsafe { &mut *host };
    if host.quit_requested {
        return 1;
    }
    let (pw, ph) = host.window.size_in_pixels();
    if host.resized {
        host.gpu.reconfigure(pw, ph);
        host.resized = false;
    }

    let ubo = if ubo_ptr.is_null() || ubo_len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(ubo_ptr, ubo_len) }
    };
    let vtx = if vtx_ptr.is_null() || vtx_len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(vtx_ptr, vtx_len) }
    };
    let idx = if idx_ptr.is_null() || idx_len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(idx_ptr, idx_len) }
    };
    let raw_cmds = if cmds_ptr.is_null() || cmd_count == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(cmds_ptr, (cmd_count as usize) * 6) }
    };

    let clear = Color {
        r: clear_r as f64,
        g: clear_g as f64,
        b: clear_b as f64,
        a: clear_a as f64,
    };
    match host
        .gpu
        .submit_frame(clear, ubo, vtx, idx, raw_cmds, cmd_count, pw, ph)
    {
        Ok(()) => 0,
        Err(e) => {
            host.set_error(e);
            -2
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_readback_rgba(
    host: *mut Host,
    out_ptr: *mut u8,
    out_cap: usize,
    out_w_h: *mut u32,
) -> i32 {
    if host.is_null() || out_ptr.is_null() || out_w_h.is_null() || out_cap == 0 {
        return -1;
    }
    let host = unsafe { &mut *host };
    let out = unsafe { slice::from_raw_parts_mut(out_ptr, out_cap) };
    match host.gpu.readback_rgba(out) {
        Ok((w, h)) => {
            let wh = unsafe { slice::from_raw_parts_mut(out_w_h, 2) };
            wh[0] = w;
            wh[1] = h;
            0
        }
        Err(e) => {
            host.set_error(e);
            -2
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_free(host: *mut Host) {
    if !host.is_null() {
        unsafe { drop(Box::from_raw(host)) };
    }
}

// ---------------------------------------------------------------------------
// Audio ABI
// ---------------------------------------------------------------------------

#[unsafe(no_mangle)]
pub extern "C" fn tn_audio_init(host: *mut Host) -> i32 {
    if host.is_null() {
        return -1;
    }
    let host = unsafe { &mut *host };
    if host.audio.is_some() {
        return 0;
    }
    match AudioEngine::init() {
        Ok(engine) => {
            host.audio = Some(engine);
            0
        }
        Err(e) => {
            host.set_error(format!("audio init failed: {e}"));
            -2
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_audio_load_bytes(
    host: *mut Host,
    sound_id: u32,
    bytes_ptr: *const u8,
    bytes_len: usize,
) -> i32 {
    if host.is_null() || bytes_ptr.is_null() || bytes_len == 0 {
        return -1;
    }
    let host = unsafe { &mut *host };
    let Some(audio) = &host.audio else {
        host.set_error("audio engine not initialized");
        return -2;
    };
    let bytes = unsafe { slice::from_raw_parts(bytes_ptr, bytes_len) };
    match audio.load_bytes(sound_id, bytes) {
        Ok(()) => 0,
        Err(e) => {
            host.set_error(e);
            -3
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_audio_sound_duration(host: *const Host, sound_id: u32) -> f32 {
    if host.is_null() {
        return -1.0;
    }
    let host = unsafe { &*host };
    host.audio
        .as_ref()
        .map(|a| a.sound_duration(sound_id))
        .unwrap_or(-1.0)
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_audio_drain_finished_voices(
    host: *mut Host,
    out_u32: *mut u32,
    max_count: u32,
) -> u32 {
    if host.is_null() || out_u32.is_null() || max_count == 0 {
        return 0;
    }
    let host = unsafe { &mut *host };
    let Some(audio) = &host.audio else {
        return 0;
    };
    let out = unsafe { slice::from_raw_parts_mut(out_u32, max_count as usize) };
    audio.drain_finished_voices(out) as u32
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_audio_set_bus_parent(host: *mut Host, bus_id: u32, parent_id: u32) {
    if host.is_null() {
        return;
    }
    let host = unsafe { &mut *host };
    if let Some(audio) = &host.audio {
        audio.set_bus_parent(bus_id, parent_id);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_audio_unload(host: *mut Host, sound_id: u32) {
    if host.is_null() {
        return;
    }
    let host = unsafe { &mut *host };
    if let Some(audio) = &host.audio {
        audio.unload(sound_id);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_audio_play(
    host: *mut Host,
    voice_id: u32,
    sound_id: u32,
    bus_id: u32,
    volume: f32,
    pan: f32,
    pitch: f32,
    loop_flag: u32,
    fade_sec: f32,
) -> i32 {
    if host.is_null() {
        return -1;
    }
    let host = unsafe { &mut *host };
    let Some(audio) = &host.audio else {
        host.set_error("audio engine not initialized");
        return -2;
    };
    match audio.play(
        voice_id,
        sound_id,
        bus_id,
        volume,
        pan,
        pitch,
        loop_flag != 0,
        fade_sec,
    ) {
        Ok(()) => 0,
        Err(e) => {
            host.set_error(e);
            -3
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_audio_set_voice(
    host: *mut Host,
    voice_id: u32,
    volume: f32,
    pan: f32,
    pitch: f32,
    seconds: f32,
) {
    if host.is_null() {
        return;
    }
    let host = unsafe { &mut *host };
    if let Some(audio) = &host.audio {
        audio.set_voice(voice_id, volume, pan, pitch, seconds);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_audio_set_voice_bounds(
    host: *mut Host,
    voice_id: u32,
    loop_start_sec: f32,
    end_sec: f32,
) {
    if host.is_null() {
        return;
    }
    let host = unsafe { &mut *host };
    if let Some(audio) = &host.audio {
        audio.set_voice_bounds(voice_id, loop_start_sec, end_sec);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_audio_stop_voice(
    host: *mut Host,
    voice_id: u32,
    fade_sec: f32,
    delay_sec: f32,
) {
    if host.is_null() {
        return;
    }
    let host = unsafe { &mut *host };
    if let Some(audio) = &host.audio {
        audio.stop_voice(voice_id, fade_sec, delay_sec);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_audio_seek_voice(host: *mut Host, voice_id: u32, seconds: f32) {
    if host.is_null() {
        return;
    }
    let host = unsafe { &mut *host };
    if let Some(audio) = &host.audio {
        audio.seek_voice(voice_id, seconds);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_audio_voice_pos(host: *const Host, voice_id: u32) -> f32 {
    if host.is_null() {
        return 0.0;
    }
    let host = unsafe { &*host };
    host.audio
        .as_ref()
        .map(|a| a.voice_pos(voice_id))
        .unwrap_or(0.0)
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_audio_set_bus_gain(host: *mut Host, bus_id: u32, gain: f32, seconds: f32) {
    if host.is_null() {
        return;
    }
    let host = unsafe { &mut *host };
    if let Some(audio) = &host.audio {
        audio.set_bus_gain(bus_id, gain, seconds);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_audio_set_suspended(host: *mut Host, suspended: u32) {
    if host.is_null() {
        return;
    }
    let host = unsafe { &mut *host };
    if let Some(audio) = &host.audio {
        audio.set_suspended(suspended != 0);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_upload_image_bytes(
    host: *mut Host,
    tex_id: u32,
    bytes_ptr: *const u8,
    bytes_len: usize,
    linear: u32,
    premultiply: u32,
    crop_x: u32,
    crop_y: u32,
    crop_w: u32,
    crop_h: u32,
    out_wh_u32_2: *mut u32,
) -> i32 {
    if host.is_null() || bytes_ptr.is_null() || bytes_len == 0 {
        return -1;
    }
    let host = unsafe { &mut *host };
    let bytes = unsafe { slice::from_raw_parts(bytes_ptr, bytes_len) };
    let crop = if crop_w > 0 && crop_h > 0 {
        Some(CropRect {
            x: crop_x,
            y: crop_y,
            w: crop_w,
            h: crop_h,
        })
    } else {
        None
    };
    match host
        .gpu
        .upload_image_bytes(tex_id, bytes, linear != 0, premultiply != 0, crop)
    {
        Ok((w, h)) => {
            if !out_wh_u32_2.is_null() {
                let out = unsafe { slice::from_raw_parts_mut(out_wh_u32_2, 2) };
                out[0] = w;
                out[1] = h;
            }
            host.clear_error();
            0
        }
        Err(e) => {
            host.set_error(e);
            -2
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_readback_png(host: *mut Host, out_ptr: *mut u8, out_cap: usize) -> i32 {
    if host.is_null() {
        return -1;
    }
    let host = unsafe { &mut *host };
    match host.gpu.readback_png() {
        Ok(png) => {
            if out_ptr.is_null() || png.len() > out_cap {
                return -(png.len() as i32);
            }
            let out = unsafe { slice::from_raw_parts_mut(out_ptr, out_cap) };
            out[..png.len()].copy_from_slice(&png);
            host.clear_error();
            png.len() as i32
        }
        Err(e) => {
            host.set_error(e);
            -1
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_font_load(
    host: *mut Host,
    alias_cstr: *const c_char,
    bytes_ptr: *const u8,
    bytes_len: usize,
    out_family_ptr: *mut u8,
    out_family_cap: usize,
) -> i32 {
    if host.is_null() || bytes_ptr.is_null() || bytes_len == 0 {
        return -1;
    }
    let host = unsafe { &mut *host };
    let alias = cstr_to_str(alias_cstr, "");
    let bytes = unsafe { slice::from_raw_parts(bytes_ptr, bytes_len) };
    match host.text.load_font(alias, bytes) {
        Ok(family) => {
            let n = if !out_family_ptr.is_null() && out_family_cap > 0 {
                let out = unsafe { slice::from_raw_parts_mut(out_family_ptr, out_family_cap) };
                copy_utf8_truncated(&family, out)
            } else {
                0
            };
            host.clear_error();
            n as i32
        }
        Err(e) => {
            host.set_error(e);
            -2
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_text_measure(
    host: *mut Host,
    family_cstr: *const c_char,
    weight: u32,
    italic: u32,
    size_px: f32,
    text_ptr: *const u8,
    text_len: usize,
    out_f32_3: *mut f32,
) -> i32 {
    if host.is_null() || out_f32_3.is_null() {
        return -1;
    }
    let host = unsafe { &mut *host };
    let family = cstr_to_str(family_cstr, "sans-serif");
    let text = if text_ptr.is_null() || text_len == 0 {
        ""
    } else {
        let bytes = unsafe { slice::from_raw_parts(text_ptr, text_len) };
        std::str::from_utf8(bytes).unwrap_or("")
    };
    let res = host
        .text
        .measure(family, weight as u16, italic != 0, size_px, text);
    let out = unsafe { slice::from_raw_parts_mut(out_f32_3, 3) };
    out.copy_from_slice(&res);
    0
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_glyph_raster(
    host: *mut Host,
    family_cstr: *const c_char,
    weight: u32,
    italic: u32,
    size_px: f32,
    outline_px: f32,
    text_ptr: *const u8,
    text_len: usize,
    out_f32_8: *mut f32,
) -> i32 {
    if host.is_null() || out_f32_8.is_null() {
        return -1;
    }
    let host = unsafe { &mut *host };
    let family = cstr_to_str(family_cstr, "sans-serif");
    let text = if text_ptr.is_null() || text_len == 0 {
        ""
    } else {
        let bytes = unsafe { slice::from_raw_parts(text_ptr, text_len) };
        std::str::from_utf8(bytes).unwrap_or("")
    };
    match host.text.raster_glyph(
        &mut host.gpu,
        family,
        weight as u16,
        italic != 0,
        size_px,
        outline_px,
        text,
    ) {
        Ok(g) => {
            let out = unsafe { slice::from_raw_parts_mut(out_f32_8, 8) };
            out.copy_from_slice(&g.to_array());
            host.clear_error();
            0
        }
        Err(e) => {
            host.set_error(e);
            -2
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tn_text_atlas_generation(host: *const Host) -> u32 {
    if host.is_null() {
        return 0;
    }
    let host = unsafe { &*host };
    host.text.atlas_generation()
}
