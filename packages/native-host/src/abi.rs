//! Flat C ABI v9 exported as `libtakten_native.{dylib,so,dll}` for `bun:ffi`.
//!
//! Use each host on its creating thread. Pointers passed across this boundary
//! must stay valid and aligned for the call. Output buffers must be exclusive
//! and disjoint from inputs and the host. C strings must be NUL-terminated.

use std::ffi::CStr;
use std::os::raw::c_char;
use std::slice;

use wgpu::Color;

use crate::Host;
use crate::audio::{AudioEngine, VoiceStart};
use crate::gpu::{GpuState, TextureSource};
use crate::input::{GamepadTracker, copy_utf8_truncated, poll_events, set_text_input};
use crate::media::CropRect;
use crate::text::TextEngine;

pub const TAKTEN_NATIVE_ABI_VERSION: u32 = 9;

#[unsafe(no_mangle)]
pub extern "C" fn tn_abi_version() -> u32 {
    TAKTEN_NATIVE_ABI_VERSION
}

unsafe fn write_error_buf(msg: &str, out_ptr: *mut u8, out_cap: usize) -> usize {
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

// The caller keeps the string alive for the duration of the borrow.
unsafe fn read_str<'a>(ptr: *const c_char) -> Option<&'a str> {
    if ptr.is_null() {
        return None;
    }
    unsafe { CStr::from_ptr(ptr) }.to_str().ok()
}

/// # Safety
/// Call on the main thread. A non-null title must be a C string.
/// A non-null error buffer must be writable for `out_err_cap` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_init(
    width: u32,
    height: u32,
    title_cstr: *const c_char,
    present_mode: u32,
    out_err_ptr: *mut u8,
    out_err_cap: usize,
) -> *mut Host {
    let title = unsafe { read_str(title_cstr) }.unwrap_or("Takten");

    let fail = |message: &str| {
        unsafe { write_error_buf(message, out_err_ptr, out_err_cap) };
        std::ptr::null_mut()
    };
    let sdl = match sdl3::init() {
        Ok(s) => s,
        Err(e) => return fail(&format!("sdl3::init failed: {e}")),
    };
    let video = match sdl.video() {
        Ok(v) => v,
        Err(e) => return fail(&format!("sdl3 video subsystem failed: {e}")),
    };
    let mut builder = video.window(title, width.max(1), height.max(1));
    builder.resizable().high_pixel_density();
    #[cfg(target_os = "macos")]
    builder.metal_view();

    let window = match builder.build() {
        Ok(w) => w,
        Err(e) => return fail(&format!("sdl3 window creation failed: {e}")),
    };
    let refresh_hz = window
        .display_mode()
        .map(|m| m.refresh_rate)
        .filter(|r| *r > 0.0)
        .unwrap_or(60.0);

    let event_pump = match sdl.event_pump() {
        Ok(ep) => ep,
        Err(e) => return fail(&format!("sdl3 event_pump failed: {e}")),
    };
    let gamepads = GamepadTracker::new(sdl.gamepad().ok());

    let gpu = match GpuState::init(&window, present_mode) {
        Ok(g) => g,
        Err(e) => return fail(&e),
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

/// # Safety
/// A non-null `host` must be live and shared for the call.
/// A non-null output must be writable for `out_cap` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_last_error(
    host: *const Host,
    out_ptr: *mut u8,
    out_cap: usize,
) -> usize {
    if host.is_null() {
        return 0;
    }
    let host = unsafe { &*host };
    unsafe { write_error_buf(&host.last_error, out_ptr, out_cap) }
}

/// # Safety
/// A non-null `host` must be live and shared for the call.
/// The output must hold five writable floats.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_window_info(host: *const Host, out_f32_5: *mut f32) {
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

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
/// A non-null title must be a C string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_set_title(host: *mut Host, title_cstr: *const c_char) {
    if host.is_null() || title_cstr.is_null() {
        return;
    }
    let host = unsafe { &mut *host };
    if let Some(title) = unsafe { read_str(title_cstr) }
        && let Err(e) = host.window.set_title(title)
    {
        host.set_error(format!("set_title failed: {e}"));
    }
}

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_set_fullscreen(host: *mut Host, fullscreen: u32) {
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

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_set_present_mode(host: *mut Host, present_mode: u32) {
    if host.is_null() {
        return;
    }
    let host = unsafe { &mut *host };
    host.gpu.set_present_mode(present_mode);
}

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
/// Non-null outputs must hold `4 * max_events` integers and `text_cap` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_poll_events(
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

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_set_relative_mouse_mode(host: *mut Host, enabled: u32) -> u32 {
    let Some(host) = (unsafe { host.as_mut() }) else {
        return 0;
    };
    // MouseUtil::set_relative_mouse_mode discards SDL's success flag.
    if unsafe { sdl3::sys::mouse::SDL_SetWindowRelativeMouseMode(host.window.raw(), enabled != 0) }
    {
        return 1;
    }
    host.set_error(format!(
        "set_relative_mouse_mode failed: {}",
        sdl3::get_error()
    ));
    0
}

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_set_text_input(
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

/// # Safety
/// A non-null `host` must be live and shared for the call.
/// A non-null output must be writable for `out_cap` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_clipboard_get(
    host: *const Host,
    out_ptr: *mut u8,
    out_cap: usize,
) -> usize {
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

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
/// A non-null text pointer must address a C string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_clipboard_set(host: *mut Host, text_cstr: *const c_char) {
    if host.is_null() || text_cstr.is_null() {
        return;
    }
    let host = unsafe { &mut *host };
    if let Some(text) = unsafe { read_str(text_cstr) }
        && let Err(e) = host.video.clipboard().set_clipboard_text(text)
    {
        host.set_error(format!("clipboard_set failed: {e}"));
    }
}

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
/// The shader buffer must be readable for `wgsl_len` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_register_shader(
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

fn gpu_result(host: &mut Host, result: Result<(), String>) -> i32 {
    match result {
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

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
/// The WGSL buffer must be readable for `wgsl_len` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_prepare_spatial(
    host: *mut Host,
    program: u32,
    wgsl_ptr: *const u8,
    wgsl_len: usize,
    modes: u32,
) -> i32 {
    if host.is_null() || wgsl_ptr.is_null() || wgsl_len == 0 {
        return -1;
    }
    let host = unsafe { &mut *host };
    let bytes = unsafe { slice::from_raw_parts(wgsl_ptr, wgsl_len) };
    let result = std::str::from_utf8(bytes)
        .map_err(|e| format!("spatial program {program}: invalid UTF-8: {e}"))
        .and_then(|source| host.gpu.prepare_spatial(program, source, modes));
    gpu_result(host, result)
}

/// # Safety
/// A non-null host must be live and exclusively borrowed. Both inputs must be
/// readable for the supplied byte lengths. Absent lookup data uses length zero.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_prepare_spatial_post(
    host: *mut Host,
    pass: u32,
    source: *const u8,
    len: usize,
    tables: *const u8,
    table_len: usize,
) -> i32 {
    let Some(host) = (unsafe { host.as_mut() }) else {
        return -1;
    };
    if source.is_null() || len == 0 || (tables.is_null() && table_len != 0) {
        return gpu_result(host, Err(format!("post pass {pass}: missing input")));
    }
    let source = unsafe { slice::from_raw_parts(source, len) };
    let tables = if table_len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(tables, table_len) }
    };
    let result = std::str::from_utf8(source)
        .map_err(|error| format!("post pass {pass}: invalid UTF-8: {error}"))
        .and_then(|source| host.gpu.prepare_spatial_post(pass, source, tables));
    gpu_result(host, result)
}

/// # Safety
/// A non-null host must be live and exclusively borrowed. The buffer must
/// contain `byte_len` readable bytes of packed vec4 rows.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_upload_spatial_probes(
    host: *mut Host,
    id: u32,
    data: *const u8,
    byte_len: usize,
) -> i32 {
    let Some(host) = (unsafe { host.as_mut() }) else {
        return -1;
    };
    if data.is_null() || byte_len == 0 {
        host.set_error(format!("empty spatial probe buffer {id}"));
        return -1;
    }
    let bytes = unsafe { slice::from_raw_parts(data, byte_len) };
    let result = host.gpu.upload_spatial_probes(id, bytes);
    gpu_result(host, result)
}

/// # Safety
/// A non-null host must be live and exclusively borrowed for the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_destroy_spatial_probes(host: *mut Host, id: u32) {
    if let Some(host) = unsafe { host.as_mut() } {
        host.gpu.destroy_spatial_probes(id);
    }
}

/// # Safety
/// A non-null host must be live and exclusively borrowed. The output must
/// hold at least three writable doubles. The fourth and fifth fields report
/// resident image bytes and the share of color storage used by the scaled canvas.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_spatial_target_bytes(
    host: *mut Host,
    out: *mut f64,
    capacity: usize,
) -> i32 {
    let Some(host) = (unsafe { host.as_mut() }) else {
        return -1;
    };
    if out.is_null() || capacity < 3 {
        host.set_error("spatial target bytes require three doubles");
        return -1;
    }
    let bytes = host.gpu.spatial_target_bytes();
    unsafe { out.copy_from_nonoverlapping(bytes.as_ptr(), bytes.len().min(capacity)) };
    host.clear_error();
    0
}

/// # Safety
/// A non-null host must be live and exclusively borrowed. The output must
/// hold `capacity` writable words. The first 17 describe the shadow cache.
/// Word 18, when requested, counts decal conversion and mip draws for this view.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_spatial_shadow_stats(
    host: *mut Host,
    camera_offset: u32,
    out: *mut u32,
    capacity: usize,
) -> i32 {
    let Some(host) = (unsafe { host.as_mut() }) else {
        return -1;
    };
    if out.is_null() || capacity < 17 {
        host.set_error("spatial shadow statistics require 17 words");
        return -1;
    }
    let Some(stats) = host.gpu.spatial_shadow_stats(camera_offset) else {
        return 1;
    };
    unsafe { out.copy_from_nonoverlapping(stats.as_ptr(), stats.len().min(capacity)) };
    host.clear_error();
    0
}

/// # Safety
/// A non-null host must be live and exclusively borrowed. The output must
/// hold `capacity` writable bytes. At 33 bytes the sample also includes
/// an RGBA16Float surface normal and depth, followed by one flags byte.
/// At 42 bytes it adds the geometric normal and full-precision depth.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_readback_spatial_sample(
    host: *mut Host,
    camera_offset: u32,
    light_index: u32,
    x: u32,
    y: u32,
    out: *mut u8,
    capacity: usize,
) -> i32 {
    let Some(host) = (unsafe { host.as_mut() }) else {
        return -1;
    };
    if out.is_null() || capacity < 24 {
        host.set_error("spatial lighting readback requires three RGBA16Float pixels");
        return -1;
    }
    let mut storage = [0u8; 42];
    let pixels = match capacity {
        24..33 => &mut storage[..24],
        33..42 => &mut storage[..33],
        _ => &mut storage[..],
    };
    match host
        .gpu
        .readback_spatial_sample(camera_offset, light_index, x, y, pixels)
    {
        Ok(true) => {
            unsafe { out.copy_from_nonoverlapping(pixels.as_ptr(), pixels.len()) };
            host.clear_error();
            0
        }
        Ok(false) => 1,
        Err(error) => gpu_result(host, Err(error)),
    }
}

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
/// The vertex and index buffers must be readable for their respective byte lengths.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_upload_spatial_mesh(
    host: *mut Host,
    mesh: u32,
    vertices_ptr: *const u8,
    vertices_len: usize,
    indices_ptr: *const u8,
    indices_len: usize,
    layout: u32,
) -> i32 {
    if host.is_null() || vertices_ptr.is_null() || indices_ptr.is_null() {
        return -1;
    }
    let host = unsafe { &mut *host };
    let vertices = unsafe { slice::from_raw_parts(vertices_ptr, vertices_len) };
    let indices = unsafe { slice::from_raw_parts(indices_ptr, indices_len) };
    let result = host
        .gpu
        .upload_spatial_mesh(mesh, vertices, indices, layout);
    gpu_result(host, result)
}

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
/// The index buffer must be readable for `indices_len` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_upload_spatial_indices(
    host: *mut Host,
    mesh: u32,
    source: u32,
    indices_ptr: *const u8,
    indices_len: usize,
) -> i32 {
    if host.is_null() || indices_ptr.is_null() {
        return -1;
    }
    let host = unsafe { &mut *host };
    let indices = unsafe { slice::from_raw_parts(indices_ptr, indices_len) };
    let result = host.gpu.upload_spatial_indices(mesh, source, indices);
    gpu_result(host, result)
}

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_destroy_spatial_mesh(host: *mut Host, mesh: u32) {
    if let Some(host) = unsafe { host.as_mut() } {
        host.gpu.destroy_spatial_mesh(mesh);
    }
}

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_dispose_spatial(host: *mut Host) {
    if let Some(host) = unsafe { host.as_mut() } {
        host.gpu.dispose_spatial();
    }
}

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
/// The RGBA buffer must be readable for `byte_len` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_upload_texture(
    host: *mut Host,
    tex_id: u32,
    rgba_ptr: *const u8,
    byte_len: usize,
    width: u32,
    height: u32,
    linear: u32,
    layers: u32,
    mip_levels: u32,
) -> i32 {
    if host.is_null() || rgba_ptr.is_null() || width == 0 || height == 0 {
        return -1;
    }
    let host = unsafe { &mut *host };
    let rgba = unsafe { slice::from_raw_parts(rgba_ptr, byte_len) };
    let size = wgpu::Extent3d {
        width,
        height,
        depth_or_array_layers: layers.max(1),
    };
    let source = if layers == 0 {
        TextureSource::Pixels
    } else {
        TextureSource::Layers
    };
    let result = host
        .gpu
        .upload_texture(tex_id, rgba, size, linear != 0, mip_levels, source);
    gpu_result(host, result)
}

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_create_render_target(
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

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_destroy_texture(host: *mut Host, tex_id: u32) {
    if host.is_null() {
        return;
    }
    let host = unsafe { &mut *host };
    host.gpu.destroy_texture(tex_id);
}

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
/// The uniform, vertex and index buffers must be readable for their byte lengths.
/// The command buffer must contain `6 * cmd_count` readable u32 words.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_submit_frame(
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
    canvas_width: u32,
    canvas_height: u32,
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
    match host.gpu.submit_frame(
        clear,
        ubo,
        vtx,
        idx,
        raw_cmds,
        cmd_count,
        (pw, ph),
        (canvas_width, canvas_height),
    ) {
        Ok(submission) => {
            host.clear_error();
            submission as i32
        }
        Err(e) => {
            host.set_error(e);
            -2
        }
    }
}

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
/// The outputs must hold `out_cap` bytes and two writable u32 values.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_readback_rgba(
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

/// # Safety
/// A non-null `host` must be the unique live pointer returned by `tn_init`.
/// Free it once on its creating thread, after all calls have returned.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_free(host: *mut Host) {
    if !host.is_null() {
        unsafe { drop(Box::from_raw(host)) };
    }
}

// ---------------------------------------------------------------------------
// Audio ABI
// ---------------------------------------------------------------------------

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_audio_init(host: *mut Host) -> i32 {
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

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
/// The sound buffer must be readable for `bytes_len` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_audio_load_bytes(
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

/// # Safety
/// A non-null `host` must be live and shared for the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_audio_sound_duration(host: *const Host, sound_id: u32) -> f32 {
    if host.is_null() {
        return -1.0;
    }
    let host = unsafe { &*host };
    host.audio
        .as_ref()
        .map(|a| a.sound_duration(sound_id))
        .unwrap_or(-1.0)
}

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
/// The output must hold `max_count` writable u32 values.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_audio_drain_finished_voices(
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

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_audio_set_bus_parent(host: *mut Host, bus_id: u32, parent_id: u32) {
    if host.is_null() {
        return;
    }
    let host = unsafe { &mut *host };
    if let Some(audio) = &host.audio {
        audio.set_bus_parent(bus_id, parent_id);
    }
}

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_audio_unload(host: *mut Host, sound_id: u32) {
    if host.is_null() {
        return;
    }
    let host = unsafe { &mut *host };
    if let Some(audio) = &host.audio {
        audio.unload(sound_id);
    }
}

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_audio_play(
    host: *mut Host,
    voice_id: u32,
    sound_id: u32,
    bus_id: u32,
    volume: f32,
    pan: f32,
    pitch: f32,
    loop_flag: u32,
    fade_sec: f32,
    from_sec: f32,
    loop_start_sec: f32,
    end_sec: f32,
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
        VoiceStart {
            bus_id,
            volume,
            pan,
            pitch,
            looping: loop_flag != 0,
            fade_sec,
            from_sec,
            loop_start_sec,
            end_sec,
        },
    ) {
        Ok(()) => 0,
        Err(e) => {
            host.set_error(e);
            -3
        }
    }
}

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_audio_set_voice(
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

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_audio_stop_voice(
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

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_audio_seek_voice(host: *mut Host, voice_id: u32, seconds: f32) {
    if host.is_null() {
        return;
    }
    let host = unsafe { &mut *host };
    if let Some(audio) = &host.audio {
        audio.seek_voice(voice_id, seconds);
    }
}

/// # Safety
/// A non-null `host` must be live and shared for the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_audio_voice_pos(host: *const Host, voice_id: u32) -> f32 {
    if host.is_null() {
        return 0.0;
    }
    let host = unsafe { &*host };
    host.audio
        .as_ref()
        .map(|a| a.voice_pos(voice_id))
        .unwrap_or(0.0)
}

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_audio_set_bus_gain(
    host: *mut Host,
    bus_id: u32,
    gain: f32,
    seconds: f32,
) {
    if host.is_null() {
        return;
    }
    let host = unsafe { &mut *host };
    if let Some(audio) = &host.audio {
        audio.set_bus_gain(bus_id, gain, seconds);
    }
}

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
/// When `len` is positive, `effects` must be readable for `len` floats.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_audio_set_bus_effects(
    host: *mut Host,
    bus_id: u32,
    effects: *const f32,
    len: usize,
    seconds: f32,
) -> i32 {
    if host.is_null() || (len != 0 && effects.is_null()) {
        return -1;
    }
    let host = unsafe { &mut *host };
    let Some(audio) = &host.audio else {
        host.set_error("audio engine not initialized");
        return -2;
    };
    let chain = if len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(effects, len) }
    };
    match audio.set_bus_effects(bus_id, chain, seconds) {
        Ok(()) => {
            host.clear_error();
            0
        }
        Err(error) => {
            host.set_error(error);
            -3
        }
    }
}

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_audio_set_suspended(host: *mut Host, suspended: u32) {
    if host.is_null() {
        return;
    }
    let host = unsafe { &mut *host };
    if let Some(audio) = &host.audio {
        audio.set_suspended(suspended != 0);
    }
}

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
/// The input must be readable for `bytes_len` bytes. If present, the output
/// must hold two writable u32 values.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_upload_image_bytes(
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

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
/// A non-null output must be writable for `out_cap` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_readback_png(host: *mut Host, out_ptr: *mut u8, out_cap: usize) -> i32 {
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

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
/// A non-null alias must be a C string. The input must contain `bytes_len` bytes.
/// A non-null output must be writable for `out_family_cap` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_font_load(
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
    let alias = unsafe { read_str(alias_cstr) }.unwrap_or("");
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

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
/// A non-null family must be a C string. Non-null text must be readable for
/// `text_len` bytes. The output must hold three writable floats.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_text_measure(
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
    let family = unsafe { read_str(family_cstr) }.unwrap_or("sans-serif");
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

/// # Safety
/// A non-null `host` must be live and exclusively borrowed for the call.
/// A non-null family must be a C string. Non-null text must be readable for
/// `text_len` bytes. The output must hold eight writable floats.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_glyph_raster(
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
    let family = unsafe { read_str(family_cstr) }.unwrap_or("sans-serif");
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

/// # Safety
/// A non-null `host` must be live and shared for the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tn_text_atlas_generation(host: *const Host) -> u32 {
    if host.is_null() {
        return 0;
    }
    let host = unsafe { &*host };
    host.text.atlas_generation()
}
