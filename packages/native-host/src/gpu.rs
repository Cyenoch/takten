//! wgpu 31.0.1 rendering subsystem for Takten native host.
//!
//! Field drop order in `GpuState` ensures `surface` drops before the owning SDL3 `Window`
//! in `Host`.

mod spatial;

use std::collections::HashMap;
use std::num::NonZeroU64;

use sdl3::video::Window;
use wgpu::rwh::HasDisplayHandle;
use wgpu::util::{TextureBlitter, TextureBlitterBuilder};
use wgpu::{
    BindGroup, BindGroupDescriptor, BindGroupEntry, BindGroupLayout, BindGroupLayoutDescriptor,
    BindGroupLayoutEntry, BindingResource, BindingType, BlendComponent, BlendFactor,
    BlendOperation, BlendState, Buffer, BufferBinding, BufferBindingType, BufferDescriptor,
    BufferUsages, Color, ColorTargetState, ColorWrites, CommandEncoderDescriptor,
    CurrentSurfaceTexture, Device, DeviceDescriptor, ErrorFilter, Extent3d, FilterMode,
    FragmentState, FrontFace, IndexFormat, Instance, InstanceDescriptor, LoadOp, MultisampleState,
    Operations, Origin3d, PipelineLayoutDescriptor, PolygonMode, PresentMode, PrimitiveState,
    PrimitiveTopology, Queue, RenderPassColorAttachment, RenderPassDescriptor, RenderPipeline,
    RenderPipelineDescriptor, RequestAdapterOptions, Sampler, SamplerBindingType,
    SamplerDescriptor, ShaderModule, ShaderModuleDescriptor, ShaderSource, ShaderStages, StoreOp,
    Surface, SurfaceCapabilities, SurfaceColorSpace, SurfaceConfiguration, TexelCopyBufferInfo,
    TexelCopyBufferLayout, TexelCopyTextureInfo, Texture, TextureAspect, TextureDescriptor,
    TextureDimension, TextureFormat, TextureSampleType, TextureUsages, TextureViewDescriptor,
    TextureViewDimension, VertexAttribute, VertexBufferLayout, VertexFormat, VertexState,
    VertexStepMode,
};

use crate::media::{CropRect, decode_image_rgba, encode_png_rgba};

pub const WHITE_TEX_ID: u32 = 0;
pub const GLYPH_ATLAS_TEX_ID: u32 = 1;
pub const GLYPH_ATLAS_SIZE: u32 = 2048;

pub const SHADER_FLAG_ADDITIVE: u32 = 1 << 1;
pub const SHADER_FLAG_UI_SDF: u32 = 1 << 2;
pub const SHADER_FLAG_CUSTOM_GLSL: u32 = 1 << 3;
pub const SHADER_FLAG_BLEND_MULTIPLY: u32 = 1 << 4;
pub const SHADER_FLAG_BLEND_SCREEN: u32 = 1 << 5;

pub const CMD_DRAW_INDEXED: u32 = 0;
pub const CMD_SCISSOR: u32 = 1;
pub const CMD_CLEAR_SCISSOR: u32 = 2;
pub const CMD_SET_GLOBALS: u32 = 3;
pub const CMD_SET_VIEWPORT: u32 = 4;
pub const CMD_SET_CUSTOM: u32 = 5;
pub const CMD_SET_RENDER_TARGET: u32 = 6;
pub const CMD_BEGIN_SPATIAL: u32 = 7;
pub const CMD_DRAW_SPATIAL: u32 = 8;
pub const CMD_END_SPATIAL: u32 = 9;
pub const CMD_LOCAL_SHADOWS: u32 = 10;
pub const CMD_SPATIAL_PROBES: u32 = 11;
pub const CMD_HOLD_SPATIAL: u32 = 12;

const VERTEX_STRIDE_STD: u64 = 48;
const VERTEX_STRIDE_UI_SDF: u64 = 120;
const DEFAULT_GLOBALS_BYTES: u64 = 128;
/// Custom material UBO size: 9 header vec4s (144 B) + 64 param vec4s (1024 B) = 1168 B.
/// Aligned stride in the shared UBO buffer is 1280 B (5 * 256 B).
pub const CUSTOM_UBO_BYTES: u64 = 1168;
pub const GLOBALS_ALIGN_BYTES: u32 = 256;

const CUSTOM_VS_WGSL: &str = r#"
struct GlobalUniforms {
  uProjectionMatrix: mat3x3<f32>,
  uWorldTransformMatrix: mat3x3<f32>,
  uWorldColorAlpha: vec4<f32>,
  uResolution: vec2<f32>,
};
@group(0) @binding(0) var<uniform> globalUniforms: GlobalUniforms;
struct CustomOut {
  @builtin(position) position: vec4<f32>,
  @location(0) vUv: vec2<f32>,
  @location(1) vColor: vec4<f32>,
  @location(2) screenUv: vec2<f32>,
  @location(3) custom: vec4<f32>,
};
@vertex fn mainVertex(
  @location(0) aPosition: vec2<f32>,
  @location(1) aUV: vec2<f32>,
  @location(2) aColor: vec4<f32>,
  @location(3) aTags: vec4<u32>,
) -> CustomOut {
  var out: CustomOut;
  out.vUv = aUV;
  out.vColor = vec4<f32>(aColor.rgb * aColor.a, aColor.a) * globalUniforms.uWorldColorAlpha;
  let proj = globalUniforms.uProjectionMatrix;
  let p = (proj * globalUniforms.uWorldTransformMatrix * vec3<f32>(aPosition, 1.0)).xy;
  out.screenUv = vec2<f32>(p.x, p.y * sign(proj[1][1])) * 0.5 + 0.5;
  out.custom = vec4<f32>(0.0);
  out.position = vec4<f32>(p, 0.0, 1.0);
  return out;
}
@vertex fn postVertex(@builtin(vertex_index) index: u32) -> CustomOut {
  let uv = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  let p = uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
  return CustomOut(vec4f(p, 0.0, 1.0), uv, vec4f(1.0), uv, vec4f(0.0));
}
"#;

// A held texture is sampled without redrawing its camera. Only this explicit
// prefix keeps its depth alive. It must not introduce a swapchain clear pass.
struct HeldCameras<'a>(&'a [[u32; 6]]);

impl<'a> HeldCameras<'a> {
    fn split(commands: &'a [[u32; 6]]) -> Result<(Self, &'a [[u32; 6]]), String> {
        let mut count = 0;
        for &[kind, camera, _, a, b, c] in commands {
            if kind != CMD_HOLD_SPATIAL {
                break;
            }
            if camera == 0 || [a, b, c] != [0; 3] {
                return Err(format!("invalid held spatial camera at command {count}"));
            }
            count += 1;
        }
        let (held, draws) = commands.split_at(count);
        Ok((Self(held), draws))
    }

    fn contains(&self, camera: u32, generation: u32) -> bool {
        self.0
            .iter()
            .any(|row| row[1] == camera && row[2] == generation)
    }
}

/// Decoded 6-word frame command from `tn_submit_frame`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DrawCmd {
    DrawIndexed {
        shader_id: u32,
        tex_id: u32,
        first_index: u32,
        index_count: u32,
        vertex_offset: i32,
    },
    Scissor {
        x: u32,
        y: u32,
        w: u32,
        h: u32,
    },
    ClearScissor,
    SetGlobals {
        byte_offset: u32,
    },
    SetViewport {
        x: u32,
        y: u32,
        w: u32,
        h: u32,
    },
    SetCustom {
        byte_offset: u32,
        map_tex_id: u32,
    },
    BeginSpatial {
        byte_offset: u32,
        x: u32,
        y: u32,
        w: u32,
        h: u32,
    },
    LocalShadows {
        byte_offset: u32,
        faces: u32,
        point_faces: u32,
        point_size: u32,
        camera: u32,
        generation: u32,
        force_full: bool,
    },
    SpatialProbes {
        id: u32,
    },
    DrawSpatial {
        mesh: u32,
        first: u32,
        count: u32,
        material_offset: u32,
        flags: u32,
    },
    EndSpatial {
        palette: u32,
        styles: u32,
        spans: u32,
        jump: u32,
    },
    SetRenderTarget {
        tex_id: u32,
        clear_rgba: u32,
        should_clear: bool,
    },
}

pub fn decode_cmd(words: [u32; 6]) -> Result<DrawCmd, String> {
    match words[0] {
        CMD_DRAW_INDEXED => Ok(DrawCmd::DrawIndexed {
            shader_id: words[1],
            tex_id: words[2],
            first_index: words[3],
            index_count: words[4],
            vertex_offset: words[5] as i32,
        }),
        CMD_SCISSOR => Ok(DrawCmd::Scissor {
            x: words[1],
            y: words[2],
            w: words[3],
            h: words[4],
        }),
        CMD_CLEAR_SCISSOR => Ok(DrawCmd::ClearScissor),
        CMD_SET_GLOBALS => Ok(DrawCmd::SetGlobals {
            byte_offset: words[1],
        }),
        CMD_SET_VIEWPORT => Ok(DrawCmd::SetViewport {
            x: words[1],
            y: words[2],
            w: words[3],
            h: words[4],
        }),
        CMD_SET_CUSTOM => Ok(DrawCmd::SetCustom {
            byte_offset: words[1],
            map_tex_id: words[2],
        }),
        CMD_SET_RENDER_TARGET => Ok(DrawCmd::SetRenderTarget {
            tex_id: words[1],
            clear_rgba: words[2],
            should_clear: words[3] != 0,
        }),
        CMD_BEGIN_SPATIAL => Ok(DrawCmd::BeginSpatial {
            byte_offset: words[1],
            x: words[2],
            y: words[3],
            w: words[4],
            h: words[5],
        }),
        CMD_DRAW_SPATIAL => Ok(DrawCmd::DrawSpatial {
            mesh: words[1],
            first: words[2],
            count: words[3],
            material_offset: words[4],
            flags: words[5],
        }),
        CMD_END_SPATIAL => {
            let [_, palette, styles, spans, jump, reserved] = words;
            if words[1..] != [0; 5]
                && (palette == 0
                    || !(1..=65535).contains(&styles)
                    || spans < styles
                    || !jump.is_power_of_two()
                    || jump > 64
                    || reserved != 0)
            {
                return Err(format!("invalid spatial outline table at row {palette}"));
            }
            Ok(DrawCmd::EndSpatial {
                palette,
                styles,
                spans,
                jump,
            })
        }
        CMD_LOCAL_SHADOWS => {
            let faces = words[2] & 0x7fff_ffff;
            let point_faces = words[3] & 0xffff;
            let point_size = words[3] >> 16;
            if !(1..=24).contains(&faces)
                || point_faces > faces
                || !point_faces.is_multiple_of(6)
                || point_faces / 6 + (faces - point_faces) > 4
                || !matches!(point_size, 128 | 256 | 512)
                || words[4] == 0
            {
                return Err(format!(
                    "camera {}: invalid local shadow budget of {faces} faces, {point_faces} point faces at {point_size}px",
                    words[4]
                ));
            }
            Ok(DrawCmd::LocalShadows {
                byte_offset: words[1],
                faces,
                point_faces,
                point_size,
                camera: words[4],
                generation: words[5],
                force_full: words[2] >> 31 != 0,
            })
        }
        CMD_SPATIAL_PROBES => Ok(DrawCmd::SpatialProbes { id: words[1] }),
        CMD_HOLD_SPATIAL => Err("held cameras must precede render commands".into()),
        other => Err(format!("unknown frame command kind: {other}")),
    }
}

/// Unpacks a `0xRRGGBBAA` integer into a `wgpu::Color`.
pub fn color_from_rgba_u32(rgba: u32) -> Color {
    Color {
        r: ((rgba >> 24) & 0xff) as f64 / 255.0,
        g: ((rgba >> 16) & 0xff) as f64 / 255.0,
        b: ((rgba >> 8) & 0xff) as f64 / 255.0,
        a: (rgba & 0xff) as f64 / 255.0,
    }
}

/// Clamps a viewport rectangle to the active render target dimensions `(target_w, target_h)`.
/// Returns `None` if the viewport or target has zero extent.
pub fn clamp_viewport(
    x: u32,
    y: u32,
    w: u32,
    h: u32,
    target_w: u32,
    target_h: u32,
) -> Option<(f32, f32, f32, f32)> {
    if w == 0 || h == 0 || target_w == 0 || target_h == 0 {
        return None;
    }
    let vx = x.min(target_w.saturating_sub(1)) as f32;
    let vy = y.min(target_h.saturating_sub(1)) as f32;
    let vw = (w as f32).min((target_w as f32) - vx).max(1.0);
    let vh = (h as f32).min((target_h as f32) - vy).max(1.0);
    Some((vx, vy, vw, vh))
}

/// ABI success codes. A skipped swapchain can still publish texture targets.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(i32)]
pub enum Submission {
    Presented = 0,
    OffscreenOnly = 2,
}

/// Selects which render passes are encoded for a given command submission.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PassFilter {
    /// Execute both offscreen (`target_tex_id != 0`) and main surface (`0`) passes.
    All,
    /// Execute only offscreen (`target_tex_id != 0`) passes (e.g. when swapchain acquisition is skipped).
    OffscreenOnly,
    /// Execute only main surface (`target_tex_id == 0`) passes (e.g. during `readback_rgba`).
    SurfaceOnly,
}

impl PassFilter {
    #[inline]
    pub fn includes(self, target_tex_id: u32) -> bool {
        match self {
            PassFilter::All => true,
            PassFilter::OffscreenOnly => target_tex_id != 0,
            PassFilter::SurfaceOnly => target_tex_id == 0,
        }
    }
}

/// Validates index and vertex buffer bounds for a `DrawIndexed` command before recording into wgpu.
pub fn validate_draw_bounds(
    first_index: u32,
    index_count: u32,
    vertex_offset: i32,
    is_sdf: bool,
    vtx_len: u64,
    idx_len: u64,
) -> Result<(), String> {
    let total_indices = idx_len / 4;
    let first = first_index as u64;
    let count = index_count as u64;
    let end = first.checked_add(count).ok_or_else(|| {
        format!("draw_indexed index range overflow: {first_index} + {index_count}")
    })?;
    if end > total_indices {
        return Err(format!(
            "draw_indexed range {first_index}..{end} exceeds index buffer length ({total_indices} indices)"
        ));
    }
    if is_sdf {
        if vertex_offset < 0 {
            return Err(format!(
                "SDF draw_indexed has negative byte offset {vertex_offset}"
            ));
        }
        let byte_off = vertex_offset as u64;
        if byte_off + VERTEX_STRIDE_UI_SDF > vtx_len {
            return Err(format!(
                "SDF draw_indexed byte offset {byte_off} exceeds vertex buffer ({vtx_len} bytes)"
            ));
        }
    } else if vtx_len < VERTEX_STRIDE_STD {
        return Err(format!(
            "draw_indexed vertex buffer too small ({vtx_len} bytes, need at least {VERTEX_STRIDE_STD})"
        ));
    }
    Ok(())
}

/// One sequential `wgpu::RenderPass` planned from a frame command stream.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PassSpec {
    /// `0` targets the main swapchain surface; non-zero targets an offscreen `RenderTarget`.
    pub target_tex_id: u32,
    /// `Some(color)` uses `LoadOp::Clear(color)`; `None` uses `LoadOp::Load`.
    pub clear: Option<Color>,
    pub cmd_start: usize,
    pub cmd_end: usize,
    // Indices of 2D commands that remain active after a nested spatial view.
    viewport: Option<usize>,
    scissor: Option<usize>,
}

impl PassSpec {
    fn commands<'a>(&self, cmds: &'a [DrawCmd]) -> impl Iterator<Item = &'a DrawCmd> {
        self.viewport
            .into_iter()
            .chain(self.scissor)
            .map(|i| &cmds[i])
            .chain(&cmds[self.cmd_start..self.cmd_end])
    }
}

/// Split at target switches and spatial views. Each view owns its depth and restores the 2D target.
///
/// If the stream does not begin with `SetRenderTarget`, an initial pass targeting the main
/// surface (`0`) cleared with `default_clear` is opened. If no pass in the stream targets
/// the main surface (`0`), a final clear pass on `0` is appended so the swapchain is never
/// left undefined.
pub fn plan_render_passes(cmds: &[DrawCmd], default_clear: Color) -> Vec<PassSpec> {
    if cmds.is_empty() {
        return vec![PassSpec {
            target_tex_id: 0,
            clear: Some(default_clear),
            cmd_start: 0,
            cmd_end: 0,
            viewport: None,
            scissor: None,
        }];
    }

    let mut passes = Vec::new();
    let mut current: Option<PassSpec> = match cmds[0] {
        DrawCmd::SetRenderTarget { .. } => None,
        _ => Some(PassSpec {
            target_tex_id: 0,
            clear: Some(default_clear),
            cmd_start: 0,
            cmd_end: 0,
            viewport: None,
            scissor: None,
        }),
    };

    let mut viewport = None;
    let mut scissor = None;
    for (i, cmd) in cmds.iter().enumerate() {
        if let Some(pass) = &mut current {
            match cmd {
                DrawCmd::SetViewport { w, h, .. } if *w > 0 && *h > 0 => viewport = Some(i),
                DrawCmd::Scissor { .. } => scissor = Some(i),
                DrawCmd::ClearScissor => scissor = None,
                DrawCmd::BeginSpatial { .. } if pass.cmd_start < i => {
                    pass.cmd_end = i;
                    passes.push(*pass);
                    pass.cmd_start = i;
                    pass.clear = None;
                }
                DrawCmd::EndSpatial { .. } => {
                    pass.cmd_end = i + 1;
                    passes.push(*pass);
                    pass.cmd_start = i + 1;
                    pass.clear = None;
                    pass.viewport = viewport;
                    pass.scissor = scissor;
                }
                _ => {}
            }
        }
        if let DrawCmd::SetRenderTarget {
            tex_id,
            clear_rgba,
            should_clear,
        } = *cmd
        {
            if let Some(mut prev) = current.take() {
                prev.cmd_end = i;
                passes.push(prev);
            }
            viewport = None;
            scissor = None;
            current = Some(PassSpec {
                target_tex_id: tex_id,
                clear: should_clear.then(|| color_from_rgba_u32(clear_rgba)),
                cmd_start: i + 1,
                cmd_end: cmds.len(),
                viewport: None,
                scissor: None,
            });
        }
    }

    if let Some(mut last) = current {
        last.cmd_end = cmds.len();
        passes.push(last);
    }

    if !passes.iter().any(|p| p.target_tex_id == 0) {
        passes.push(PassSpec {
            target_tex_id: 0,
            clear: Some(default_clear),
            cmd_start: cmds.len(),
            cmd_end: cmds.len(),
            viewport: None,
            scissor: None,
        });
    }

    passes
}

/// Clamps a scissor rectangle to the render target dimensions `(target_w, target_h)`.
/// Returns `None` if the clamped rectangle has zero area.
pub fn clamp_scissor(
    x: u32,
    y: u32,
    w: u32,
    h: u32,
    target_w: u32,
    target_h: u32,
) -> Option<(u32, u32, u32, u32)> {
    if x >= target_w || y >= target_h || w == 0 || h == 0 {
        return None;
    }
    let cw = w.min(target_w - x);
    let ch = h.min(target_h - y);
    if cw == 0 || ch == 0 {
        None
    } else {
        Some((x, y, cw, ch))
    }
}

struct OwnedDisplay(wgpu::rwh::RawDisplayHandle);

impl std::fmt::Debug for OwnedDisplay {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_tuple("OwnedDisplay").field(&self.0).finish()
    }
}

unsafe impl Send for OwnedDisplay {}
unsafe impl Sync for OwnedDisplay {}

impl HasDisplayHandle for OwnedDisplay {
    fn display_handle(&self) -> Result<wgpu::rwh::DisplayHandle<'_>, wgpu::rwh::HandleError> {
        Ok(unsafe { wgpu::rwh::DisplayHandle::borrow_raw(self.0) })
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum TextureSource {
    Pixels,
    Layers,
    Image { premultiplied: bool },
    RenderTarget,
}

struct TextureEntry {
    revision: u64,
    texture: Texture,
    view: wgpu::TextureView,
    bind_group: BindGroup,
    width: u32,
    height: u32,
    linear: bool,
    source: TextureSource,
}

impl TextureEntry {
    fn mark_written(&mut self, revision: &mut u64) {
        *revision += 1;
        self.revision = *revision;
    }
}

fn select_present_mode(caps: &SurfaceCapabilities, requested: u32) -> PresentMode {
    match requested {
        1 if caps.present_modes.contains(&PresentMode::Immediate) => PresentMode::Immediate,
        1 => PresentMode::AutoNoVsync,
        2 if caps.present_modes.contains(&PresentMode::Mailbox) => PresentMode::Mailbox,
        _ => PresentMode::Fifo,
    }
}

struct PipelineEntry {
    pipeline: RenderPipeline,
    is_sdf: bool,
    is_custom: bool,
}

struct ScaledCanvas {
    view: wgpu::TextureView,
    blitter: TextureBlitter,
}

pub struct GpuState {
    resource_revision: u64,
    textures: HashMap<u32, TextureEntry>,
    spatial: Option<spatial::Spatial>,
    pipelines: HashMap<u32, PipelineEntry>,
    linear_sampler: Sampler,
    nearest_sampler: Sampler,
    globals_bgl: BindGroupLayout,
    custom_bgl: BindGroupLayout,
    tex_bgl: BindGroupLayout,
    custom_vs_module: ShaderModule,
    globals_buf: Buffer,
    globals_bg: BindGroup,
    custom_bg: BindGroup,
    globals_cap_bytes: u64,
    vtx_buf: Buffer,
    vtx_cap_bytes: u64,
    idx_buf: Buffer,
    idx_cap_bytes: u64,
    last_clear: Color,
    last_cmds: Vec<DrawCmd>,
    last_vtx_len: u64,
    last_idx_len: u64,
    last_submission: Option<Submission>,
    canvas: Option<ScaledCanvas>,
    surface_caps: SurfaceCapabilities,
    surface: Surface<'static>,
    config: SurfaceConfiguration,
    device: Device,
    queue: Queue,
}

impl GpuState {
    pub fn init(window: &Window, present_mode: u32) -> Result<Self, String> {
        let raw_display = window
            .display_handle()
            .map_err(|e| format!("failed to obtain window display handle: {e}"))?
            .as_raw();
        let instance = Instance::new(InstanceDescriptor::new_with_display_handle(Box::new(
            OwnedDisplay(raw_display),
        )));

        // SAFETY: `Host` stores `gpu: GpuState` before `window: Window` so `surface` drops first.
        let surface_target = unsafe {
            wgpu::SurfaceTargetUnsafe::from_window(window)
                .map_err(|e| format!("failed to build wgpu surface target from SDL3 window: {e}"))?
        };
        let surface = unsafe {
            instance
                .create_surface_unsafe(surface_target)
                .map_err(|e| format!("failed to create wgpu surface: {e}"))?
        };

        let adapter = pollster::block_on(instance.request_adapter(&RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            compatible_surface: Some(&surface),
            force_fallback_adapter: false,
            apply_limit_buckets: false,
        }))
        .map_err(|e| {
            format!(
                "no compatible GPU adapter found (verify Metal/Vulkan/DX12 drivers are installed): {e}"
            )
        })?;

        let (device, queue) = pollster::block_on(adapter.request_device(&DeviceDescriptor {
            label: Some("takten_native_device"),
            ..Default::default()
        }))
        .map_err(|e| {
            format!(
                "failed to request GPU device from adapter '{}': {e}",
                adapter.get_info().name
            )
        })?;
        device.on_uncaptured_error(std::sync::Arc::new(|err| {
            eprintln!("[takten_native] wgpu uncaptured error: {err}");
        }));

        let surface_caps = surface.get_capabilities(&adapter);
        if surface_caps.formats.is_empty() {
            return Err(format!(
                "surface reports no supported pixel formats on backend {:?}",
                adapter.get_info().backend
            ));
        }
        let format = surface_caps
            .formats
            .iter()
            .copied()
            .find(|f| *f == TextureFormat::Bgra8Unorm || *f == TextureFormat::Rgba8Unorm)
            .unwrap_or(surface_caps.formats[0]);
        let chosen_present = select_present_mode(&surface_caps, present_mode);
        let (pw, ph) = window.size_in_pixels();

        let config = SurfaceConfiguration {
            usage: TextureUsages::RENDER_ATTACHMENT,
            format,
            color_space: SurfaceColorSpace::Srgb,
            width: pw.max(1),
            height: ph.max(1),
            present_mode: chosen_present,
            alpha_mode: surface_caps.alpha_modes[0],
            view_formats: vec![],
            desired_maximum_frame_latency: 2,
        };
        surface.configure(&device, &config);

        let init_globals_cap = 4096u64;
        let globals_buf = device.create_buffer(&BufferDescriptor {
            label: Some("takten_globals"),
            size: init_globals_cap,
            usage: BufferUsages::UNIFORM
                | BufferUsages::STORAGE
                | BufferUsages::INDEX
                | BufferUsages::COPY_SRC
                | BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let globals_bgl = device.create_bind_group_layout(&BindGroupLayoutDescriptor {
            label: Some("takten_globals_bgl"),
            entries: &[BindGroupLayoutEntry {
                binding: 0,
                visibility: ShaderStages::VERTEX_FRAGMENT,
                ty: BindingType::Buffer {
                    ty: BufferBindingType::Uniform,
                    has_dynamic_offset: true,
                    min_binding_size: NonZeroU64::new(DEFAULT_GLOBALS_BYTES),
                },
                count: None,
            }],
        });
        let globals_bg = device.create_bind_group(&BindGroupDescriptor {
            label: Some("takten_globals_bg"),
            layout: &globals_bgl,
            entries: &[BindGroupEntry {
                binding: 0,
                resource: BindingResource::Buffer(BufferBinding {
                    buffer: &globals_buf,
                    offset: 0,
                    size: NonZeroU64::new(DEFAULT_GLOBALS_BYTES),
                }),
            }],
        });
        let custom_bgl = device.create_bind_group_layout(&BindGroupLayoutDescriptor {
            label: Some("takten_custom_bgl"),
            entries: &[BindGroupLayoutEntry {
                binding: 0,
                visibility: ShaderStages::FRAGMENT,
                ty: BindingType::Buffer {
                    ty: BufferBindingType::Uniform,
                    has_dynamic_offset: true,
                    min_binding_size: NonZeroU64::new(CUSTOM_UBO_BYTES),
                },
                count: None,
            }],
        });
        let custom_bg = device.create_bind_group(&BindGroupDescriptor {
            label: Some("takten_custom_bg"),
            layout: &custom_bgl,
            entries: &[BindGroupEntry {
                binding: 0,
                resource: BindingResource::Buffer(BufferBinding {
                    buffer: &globals_buf,
                    offset: 0,
                    size: NonZeroU64::new(CUSTOM_UBO_BYTES),
                }),
            }],
        });
        let custom_vs_module = device.create_shader_module(ShaderModuleDescriptor {
            label: Some("takten_custom_vs"),
            source: ShaderSource::Wgsl(CUSTOM_VS_WGSL.into()),
        });

        let tex_bgl = device.create_bind_group_layout(&BindGroupLayoutDescriptor {
            label: Some("takten_tex_bgl"),
            entries: &[
                BindGroupLayoutEntry {
                    binding: 0,
                    visibility: ShaderStages::FRAGMENT,
                    ty: BindingType::Texture {
                        sample_type: TextureSampleType::Float { filterable: true },
                        view_dimension: TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                BindGroupLayoutEntry {
                    binding: 1,
                    visibility: ShaderStages::FRAGMENT,
                    ty: BindingType::Sampler(SamplerBindingType::Filtering),
                    count: None,
                },
            ],
        });

        let linear_sampler = device.create_sampler(&SamplerDescriptor {
            label: Some("takten_sampler_linear"),
            mag_filter: FilterMode::Linear,
            min_filter: FilterMode::Linear,
            ..Default::default()
        });
        let nearest_sampler = device.create_sampler(&SamplerDescriptor {
            label: Some("takten_sampler_nearest"),
            mag_filter: FilterMode::Nearest,
            min_filter: FilterMode::Nearest,
            ..Default::default()
        });

        let init_vtx_cap = 1024 * 4 * VERTEX_STRIDE_STD;
        let init_idx_cap = 1024 * 6 * 4;
        let vtx_buf = device.create_buffer(&BufferDescriptor {
            label: Some("takten_vtx"),
            size: init_vtx_cap,
            usage: BufferUsages::VERTEX | BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let idx_buf = device.create_buffer(&BufferDescriptor {
            label: Some("takten_idx"),
            size: init_idx_cap,
            usage: BufferUsages::INDEX | BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let mut state = Self {
            resource_revision: 0,
            textures: HashMap::new(),
            spatial: None,
            pipelines: HashMap::new(),
            linear_sampler,
            nearest_sampler,
            globals_bgl,
            custom_bgl,
            tex_bgl,
            custom_vs_module,
            globals_buf,
            globals_bg,
            custom_bg,
            globals_cap_bytes: init_globals_cap,
            vtx_buf,
            vtx_cap_bytes: init_vtx_cap,
            idx_buf,
            idx_cap_bytes: init_idx_cap,
            last_clear: Color::BLACK,
            last_cmds: Vec::new(),
            last_vtx_len: 0,
            last_idx_len: 0,
            last_submission: None,
            canvas: None,
            surface_caps,
            surface,
            config,
            device,
            queue,
        };
        // Reserved tex_id = 0: 1x1 opaque white for solid shapes, lines, and untextured quads.
        state.upload_texture(
            WHITE_TEX_ID,
            &[255, 255, 255, 255],
            Extent3d::default(),
            false,
            1,
            TextureSource::Pixels,
        )?;
        // Reserved tex_id = 1: 2048x2048 dynamic glyph atlas (premultiplied RGBA8).
        state.init_glyph_atlas()?;
        Ok(state)
    }

    fn init_glyph_atlas(&mut self) -> Result<(), String> {
        let texture = self.device.create_texture(&TextureDescriptor {
            label: Some("takten_glyph_atlas"),
            size: Extent3d {
                width: GLYPH_ATLAS_SIZE,
                height: GLYPH_ATLAS_SIZE,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: TextureDimension::D2,
            format: TextureFormat::Rgba8Unorm,
            usage: TextureUsages::TEXTURE_BINDING | TextureUsages::COPY_DST,
            view_formats: &[],
            texture_binding_view_dimension: None,
        });
        let view = texture.create_view(&TextureViewDescriptor::default());
        let bind_group = self.device.create_bind_group(&BindGroupDescriptor {
            label: Some("takten_glyph_atlas_bg"),
            layout: &self.tex_bgl,
            entries: &[
                BindGroupEntry {
                    binding: 0,
                    resource: BindingResource::TextureView(&view),
                },
                BindGroupEntry {
                    binding: 1,
                    resource: BindingResource::Sampler(&self.linear_sampler),
                },
            ],
        });
        self.textures.insert(
            GLYPH_ATLAS_TEX_ID,
            TextureEntry {
                revision: 0,
                texture,
                view,
                bind_group,
                width: GLYPH_ATLAS_SIZE,
                height: GLYPH_ATLAS_SIZE,
                linear: true,
                source: TextureSource::Pixels,
            },
        );
        self.clear_glyph_atlas()
    }

    pub fn clear_glyph_atlas(&mut self) -> Result<(), String> {
        let entry = self
            .textures
            .get(&GLYPH_ATLAS_TEX_ID)
            .ok_or_else(|| "glyph atlas texture not initialized".to_string())?;
        let zeros = vec![0u8; (GLYPH_ATLAS_SIZE * GLYPH_ATLAS_SIZE * 4) as usize];
        self.queue.write_texture(
            TexelCopyTextureInfo {
                texture: &entry.texture,
                mip_level: 0,
                origin: Origin3d::ZERO,
                aspect: TextureAspect::All,
            },
            &zeros,
            TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(GLYPH_ATLAS_SIZE * 4),
                rows_per_image: Some(GLYPH_ATLAS_SIZE),
            },
            Extent3d {
                width: GLYPH_ATLAS_SIZE,
                height: GLYPH_ATLAS_SIZE,
                depth_or_array_layers: 1,
            },
        );
        Ok(())
    }

    pub fn reconfigure(&mut self, pixel_w: u32, pixel_h: u32) {
        if pixel_w == 0 || pixel_h == 0 {
            return;
        }
        self.config.width = pixel_w;
        self.config.height = pixel_h;
        self.surface.configure(&self.device, &self.config);
    }

    pub fn set_present_mode(&mut self, present_mode: u32) {
        let next = select_present_mode(&self.surface_caps, present_mode);
        if self.config.present_mode != next {
            self.config.present_mode = next;
            self.surface.configure(&self.device, &self.config);
        }
    }

    fn ensure_globals_cap(&mut self, bytes: u64) {
        let required = bytes.max(CUSTOM_UBO_BYTES);
        if required <= self.globals_cap_bytes {
            return;
        }
        let next = required
            .next_power_of_two()
            .max(4096)
            .min(self.device.limits().max_storage_buffer_binding_size);
        self.globals_buf = self.device.create_buffer(&BufferDescriptor {
            label: Some("takten_globals"),
            size: next,
            usage: BufferUsages::UNIFORM
                | BufferUsages::STORAGE
                | BufferUsages::INDEX
                | BufferUsages::COPY_SRC
                | BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        self.globals_bg = self.device.create_bind_group(&BindGroupDescriptor {
            label: Some("takten_globals_bg"),
            layout: &self.globals_bgl,
            entries: &[BindGroupEntry {
                binding: 0,
                resource: BindingResource::Buffer(BufferBinding {
                    buffer: &self.globals_buf,
                    offset: 0,
                    size: NonZeroU64::new(DEFAULT_GLOBALS_BYTES),
                }),
            }],
        });
        self.custom_bg = self.device.create_bind_group(&BindGroupDescriptor {
            label: Some("takten_custom_bg"),
            layout: &self.custom_bgl,
            entries: &[BindGroupEntry {
                binding: 0,
                resource: BindingResource::Buffer(BufferBinding {
                    buffer: &self.globals_buf,
                    offset: 0,
                    size: NonZeroU64::new(CUSTOM_UBO_BYTES),
                }),
            }],
        });
        self.globals_cap_bytes = next;
    }

    fn ensure_vtx_cap(&mut self, bytes: u64) {
        if bytes <= self.vtx_cap_bytes {
            return;
        }
        let next = bytes.next_power_of_two().max(64 * 1024);
        self.vtx_buf = self.device.create_buffer(&BufferDescriptor {
            label: Some("takten_vtx"),
            size: next,
            usage: BufferUsages::VERTEX | BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        self.vtx_cap_bytes = next;
    }

    fn ensure_idx_cap(&mut self, bytes: u64) {
        if bytes <= self.idx_cap_bytes {
            return;
        }
        let next = bytes.next_power_of_two().max(32 * 1024);
        self.idx_buf = self.device.create_buffer(&BufferDescriptor {
            label: Some("takten_idx"),
            size: next,
            usage: BufferUsages::INDEX | BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        self.idx_cap_bytes = next;
    }

    pub fn register_shader(&mut self, id: u32, wgsl: &str, flags: u32) -> Result<(), String> {
        let additive = (flags & SHADER_FLAG_ADDITIVE) != 0;
        let is_sdf = (flags & SHADER_FLAG_UI_SDF) != 0;
        let is_custom_glsl = (flags & SHADER_FLAG_CUSTOM_GLSL) != 0;
        let blend_multiply = (flags & SHADER_FLAG_BLEND_MULTIPLY) != 0;
        let blend_screen = (flags & SHADER_FLAG_BLEND_SCREEN) != 0;

        let error_scope = self.device.push_error_scope(ErrorFilter::Validation);
        let shader = if is_custom_glsl {
            self.device.create_shader_module(ShaderModuleDescriptor {
                label: Some("takten_custom_glsl"),
                source: ShaderSource::Glsl {
                    shader: wgsl.into(),
                    stage: wgpu::naga::ShaderStage::Fragment,
                    defines: &[],
                },
            })
        } else {
            self.device.create_shader_module(ShaderModuleDescriptor {
                label: Some("takten_shader"),
                source: ShaderSource::Wgsl(wgsl.into()),
            })
        };

        let bgls_sdf = [Some(&self.globals_bgl)];
        let bgls_tex = [Some(&self.globals_bgl), Some(&self.tex_bgl)];
        let bgls_custom = [
            Some(&self.globals_bgl),
            Some(&self.tex_bgl),
            Some(&self.custom_bgl),
            Some(&self.tex_bgl),
        ];
        let layout = self
            .device
            .create_pipeline_layout(&PipelineLayoutDescriptor {
                label: Some("takten_pipeline_layout"),
                bind_group_layouts: if is_custom_glsl {
                    &bgls_custom
                } else if is_sdf {
                    &bgls_sdf
                } else {
                    &bgls_tex
                },
                immediate_size: 0,
            });

        let std_attrs: [VertexAttribute; 4] = [
            VertexAttribute {
                format: VertexFormat::Float32x2,
                offset: 0,
                shader_location: 0,
            },
            VertexAttribute {
                format: VertexFormat::Float32x2,
                offset: 8,
                shader_location: 1,
            },
            VertexAttribute {
                format: VertexFormat::Float32x4,
                offset: 16,
                shader_location: 2,
            },
            VertexAttribute {
                format: VertexFormat::Uint32x4,
                offset: 32,
                shader_location: 3,
            },
        ];
        let sdf_attrs: [VertexAttribute; 9] = [
            VertexAttribute {
                format: VertexFormat::Float32x2,
                offset: 0,
                shader_location: 0,
            },
            VertexAttribute {
                format: VertexFormat::Float32x2,
                offset: 8,
                shader_location: 1,
            },
            VertexAttribute {
                format: VertexFormat::Float32x2,
                offset: 16,
                shader_location: 2,
            },
            VertexAttribute {
                format: VertexFormat::Float32x4,
                offset: 24,
                shader_location: 3,
            },
            VertexAttribute {
                format: VertexFormat::Float32x4,
                offset: 40,
                shader_location: 4,
            },
            VertexAttribute {
                format: VertexFormat::Float32x4,
                offset: 56,
                shader_location: 5,
            },
            VertexAttribute {
                format: VertexFormat::Float32x4,
                offset: 72,
                shader_location: 6,
            },
            VertexAttribute {
                format: VertexFormat::Float32x4,
                offset: 88,
                shader_location: 7,
            },
            VertexAttribute {
                format: VertexFormat::Float32x4,
                offset: 104,
                shader_location: 8,
            },
        ];
        let (stride, attributes): (u64, &[VertexAttribute]) = if is_sdf {
            (VERTEX_STRIDE_UI_SDF, &sdf_attrs)
        } else {
            (VERTEX_STRIDE_STD, &std_attrs)
        };

        let blend = if additive {
            BlendState {
                color: BlendComponent {
                    src_factor: BlendFactor::One,
                    dst_factor: BlendFactor::One,
                    operation: BlendOperation::Add,
                },
                alpha: BlendComponent {
                    src_factor: BlendFactor::One,
                    dst_factor: BlendFactor::One,
                    operation: BlendOperation::Add,
                },
            }
        } else if blend_multiply {
            BlendState {
                color: BlendComponent {
                    src_factor: BlendFactor::Dst,
                    dst_factor: BlendFactor::OneMinusSrcAlpha,
                    operation: BlendOperation::Add,
                },
                alpha: BlendComponent {
                    src_factor: BlendFactor::One,
                    dst_factor: BlendFactor::OneMinusSrcAlpha,
                    operation: BlendOperation::Add,
                },
            }
        } else if blend_screen {
            BlendState {
                color: BlendComponent {
                    src_factor: BlendFactor::One,
                    dst_factor: BlendFactor::OneMinusSrc,
                    operation: BlendOperation::Add,
                },
                alpha: BlendComponent {
                    src_factor: BlendFactor::One,
                    dst_factor: BlendFactor::OneMinusSrcAlpha,
                    operation: BlendOperation::Add,
                },
            }
        } else {
            BlendState {
                color: BlendComponent {
                    src_factor: BlendFactor::One,
                    dst_factor: BlendFactor::OneMinusSrcAlpha,
                    operation: BlendOperation::Add,
                },
                alpha: BlendComponent {
                    src_factor: BlendFactor::One,
                    dst_factor: BlendFactor::OneMinusSrcAlpha,
                    operation: BlendOperation::Add,
                },
            }
        };

        let vs_module = if is_custom_glsl {
            &self.custom_vs_module
        } else {
            &shader
        };
        let frag_entry = if is_custom_glsl {
            "main"
        } else {
            "mainFragment"
        };

        let pipeline = self
            .device
            .create_render_pipeline(&RenderPipelineDescriptor {
                label: Some("takten_pipeline"),
                layout: Some(&layout),
                vertex: VertexState {
                    module: vs_module,
                    entry_point: Some("mainVertex"),
                    compilation_options: Default::default(),
                    buffers: &[Some(VertexBufferLayout {
                        array_stride: stride,
                        step_mode: VertexStepMode::Vertex,
                        attributes,
                    })],
                },
                fragment: Some(FragmentState {
                    module: &shader,
                    entry_point: Some(frag_entry),
                    compilation_options: Default::default(),
                    targets: &[Some(ColorTargetState {
                        format: self.config.format,
                        blend: Some(blend),
                        write_mask: ColorWrites::ALL,
                    })],
                }),
                primitive: PrimitiveState {
                    topology: PrimitiveTopology::TriangleList,
                    front_face: FrontFace::Ccw,
                    cull_mode: None,
                    polygon_mode: PolygonMode::Fill,
                    ..Default::default()
                },
                depth_stencil: None,
                multisample: MultisampleState::default(),
                multiview_mask: None,
                cache: None,
            });

        if let Some(err) = pollster::block_on(error_scope.pop()) {
            return Err(format!("shader {id} validation failed: {err}"));
        }

        self.pipelines.insert(
            id,
            PipelineEntry {
                pipeline,
                is_sdf,
                is_custom: is_custom_glsl,
            },
        );
        Ok(())
    }

    pub(crate) fn upload_texture(
        &mut self,
        tex_id: u32,
        rgba: &[u8],
        size: Extent3d,
        linear: bool,
        mip_levels: u32,
        source: TextureSource,
    ) -> Result<(), String> {
        let Extent3d {
            width,
            height,
            depth_or_array_layers: depth,
        } = size;
        let limits = self.device.limits();
        if width.max(height) > limits.max_texture_dimension_2d
            || depth > limits.max_texture_array_layers
        {
            return Err(format!(
                "texture {tex_id} exceeds device limits: {width}x{height}x{depth}"
            ));
        }
        let max_mips = size.max_mips(TextureDimension::D2);
        if mip_levels > max_mips || max_mips == 0 {
            return Err(format!(
                "texture {tex_id}: invalid mip count {mip_levels} for {width}x{height}"
            ));
        }
        let generate = mip_levels == 0 && max_mips > 1;
        let levels = if generate {
            max_mips
        } else {
            mip_levels.max(1)
        };
        if generate && self.spatial.is_none() {
            return Err(format!(
                "texture {tex_id} requests unprepared mip pipelines"
            ));
        }
        let uploads = (0..mip_levels.max(1)).map(|mip| {
            let extent = size.mip_level_size(mip, TextureDimension::D2);
            let len = extent.width as usize * extent.height as usize * depth as usize * 4;
            (mip, extent, len)
        });
        let expected: usize = uploads.clone().map(|(_, _, bytes)| bytes).sum();
        if width == 0 || height == 0 || rgba.len() < expected {
            return Err(format!(
                "texture {tex_id} invalid upload: {width}x{height}, {} bytes (need {expected})",
                rgba.len()
            ));
        }

        let reuse = self.textures.get(&tex_id).is_some_and(|e| {
            e.source == source
                && e.width == width
                && e.height == height
                && e.linear == linear
                && e.texture.depth_or_array_layers() == depth
                && e.texture.mip_level_count() == levels
                && e.texture.usage().contains(TextureUsages::RENDER_ATTACHMENT) == generate
        });

        if let Some(spatial) = &mut self.spatial
            && (!reuse || matches!(source, TextureSource::Image { .. }))
            && self.textures.contains_key(&tex_id)
        {
            // A decoded image can have a resident, bottom-up material view.
            // Even an in-place update replaces the pixels behind that view.
            spatial.forget_texture(tex_id);
        }
        if !reuse {
            let texture = self.device.create_texture(&TextureDescriptor {
                label: Some("takten_tex"),
                size,
                mip_level_count: levels,
                sample_count: 1,
                dimension: TextureDimension::D2,
                format: TextureFormat::Rgba8Unorm,
                usage: TextureUsages::TEXTURE_BINDING
                    | TextureUsages::COPY_DST
                    | if generate {
                        TextureUsages::RENDER_ATTACHMENT
                    } else {
                        TextureUsages::empty()
                    },
                view_formats: &[TextureFormat::Rgba8UnormSrgb],
                texture_binding_view_dimension: None,
            });
            let view = texture.create_view(&TextureViewDescriptor {
                dimension: Some(TextureViewDimension::D2),
                // A 2D sprite samples the authored page, including atlas borders.
                mip_level_count: Some(1),
                array_layer_count: Some(1),
                ..Default::default()
            });
            let sampler = if linear {
                &self.linear_sampler
            } else {
                &self.nearest_sampler
            };
            let bind_group = self.device.create_bind_group(&BindGroupDescriptor {
                label: Some("takten_tex_bg"),
                layout: &self.tex_bgl,
                entries: &[
                    BindGroupEntry {
                        binding: 0,
                        resource: BindingResource::TextureView(&view),
                    },
                    BindGroupEntry {
                        binding: 1,
                        resource: BindingResource::Sampler(sampler),
                    },
                ],
            });
            self.textures.insert(
                tex_id,
                TextureEntry {
                    revision: 0,
                    texture,
                    view,
                    bind_group,
                    width,
                    height,
                    linear,
                    source,
                },
            );
        }

        let entry = self
            .textures
            .get_mut(&tex_id)
            .expect("texture entry inserted");
        entry.mark_written(&mut self.resource_revision);
        let mut offset = 0;
        for (mip_level, extent, len) in uploads {
            self.queue.write_texture(
                TexelCopyTextureInfo {
                    texture: &entry.texture,
                    mip_level,
                    origin: Origin3d::ZERO,
                    aspect: TextureAspect::All,
                },
                &rgba[offset..offset + len],
                TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(extent.width * 4),
                    rows_per_image: Some(extent.height),
                },
                extent,
            );
            offset += len;
        }
        if generate {
            let spatial = self.spatial.as_ref().expect("checked mip pipelines");
            spatial.generate_mips(
                &self.device,
                &self.queue,
                &entry.texture,
                source == TextureSource::Layers,
            );
        }
        Ok(())
    }

    pub fn update_texture_region(
        &mut self,
        tex_id: u32,
        x: u32,
        y: u32,
        width: u32,
        height: u32,
        rgba: &[u8],
    ) -> Result<(), String> {
        let entry = self
            .textures
            .get_mut(&tex_id)
            .ok_or_else(|| format!("texture {tex_id} not found for region update"))?;
        if width == 0
            || height == 0
            || width > entry.width.saturating_sub(x)
            || height > entry.height.saturating_sub(y)
        {
            return Err(format!(
                "region ({x},{y},{width},{height}) out of bounds for texture {tex_id} ({}x{})",
                entry.width, entry.height
            ));
        }
        if entry.texture.mip_level_count() > 1
            && (!entry
                .texture
                .usage()
                .contains(TextureUsages::RENDER_ATTACHMENT)
                || self.spatial.is_none())
        {
            return Err(format!(
                "texture {tex_id} requires a complete mip chain upload"
            ));
        }
        let expected = (width as usize) * (height as usize) * 4;
        if rgba.len() < expected {
            return Err(format!(
                "region update buffer too small: {} (need {expected})",
                rgba.len()
            ));
        }
        entry.mark_written(&mut self.resource_revision);
        self.queue.write_texture(
            TexelCopyTextureInfo {
                texture: &entry.texture,
                mip_level: 0,
                origin: Origin3d { x, y, z: 0 },
                aspect: TextureAspect::All,
            },
            &rgba[..expected],
            TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(width * 4),
                rows_per_image: Some(height),
            },
            Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );
        if let Some(spatial) = &mut self.spatial {
            if entry.texture.mip_level_count() > 1 {
                spatial.generate_mips(
                    &self.device,
                    &self.queue,
                    &entry.texture,
                    entry.source == TextureSource::Layers,
                );
            }
            if matches!(entry.source, TextureSource::Image { .. }) {
                spatial.forget_texture(tex_id);
            }
        }
        Ok(())
    }

    pub fn upload_image_bytes(
        &mut self,
        tex_id: u32,
        bytes: &[u8],
        linear: bool,
        premultiply: bool,
        crop: Option<CropRect>,
    ) -> Result<(u32, u32), String> {
        let (rgba, w, h) = decode_image_rgba(bytes, crop, premultiply)?;
        let size = Extent3d {
            width: w,
            height: h,
            depth_or_array_layers: 1,
        };
        let generate = linear && self.spatial.is_some() && crop.is_none();
        self.upload_texture(
            tex_id,
            &rgba,
            size,
            linear,
            u32::from(!generate),
            TextureSource::Image {
                premultiplied: premultiply,
            },
        )?;
        Ok((w, h))
    }

    /// Allocates or resizes an offscreen render-target texture matching the swapchain format
    /// so every existing pipeline renders into it directly, and registers its bind group so
    /// subsequent passes can sample it via `tex_id` just like a regular texture.
    pub fn create_render_target(
        &mut self,
        tex_id: u32,
        width: u32,
        height: u32,
    ) -> Result<(), String> {
        if tex_id == WHITE_TEX_ID || tex_id == GLYPH_ATLAS_TEX_ID {
            return Err(format!(
                "render target cannot overwrite reserved texture id {tex_id}"
            ));
        }
        if width == 0 || height == 0 {
            return Err(format!(
                "render target {tex_id} dimensions must be > 0 (got {width}x{height})"
            ));
        }
        let reuse = self.textures.get(&tex_id).is_some_and(|e| {
            e.source == TextureSource::RenderTarget && e.width == width && e.height == height
        });
        if reuse {
            return Ok(());
        }

        let error_scope = self.device.push_error_scope(ErrorFilter::Validation);
        let texture = self.device.create_texture(&TextureDescriptor {
            label: Some("takten_render_target"),
            size: Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: TextureDimension::D2,
            format: self.config.format,
            usage: TextureUsages::TEXTURE_BINDING
                | TextureUsages::RENDER_ATTACHMENT
                | TextureUsages::COPY_SRC,
            view_formats: &[],
            texture_binding_view_dimension: None,
        });
        let view = texture.create_view(&TextureViewDescriptor::default());
        let bind_group = self.device.create_bind_group(&BindGroupDescriptor {
            label: Some("takten_render_target_bg"),
            layout: &self.tex_bgl,
            entries: &[
                BindGroupEntry {
                    binding: 0,
                    resource: BindingResource::TextureView(&view),
                },
                BindGroupEntry {
                    binding: 1,
                    resource: BindingResource::Sampler(&self.linear_sampler),
                },
            ],
        });
        if let Some(err) = pollster::block_on(error_scope.pop()) {
            return Err(format!(
                "render target {tex_id} ({width}x{height}) creation failed: {err}"
            ));
        }

        if let Some(spatial) = &mut self.spatial
            && self.textures.contains_key(&tex_id)
        {
            spatial.forget_texture(tex_id);
        }
        self.resource_revision += 1;
        self.textures.insert(
            tex_id,
            TextureEntry {
                revision: self.resource_revision,
                texture,
                view,
                bind_group,
                width,
                height,
                linear: true,
                source: TextureSource::RenderTarget,
            },
        );
        Ok(())
    }

    pub fn destroy_texture(&mut self, tex_id: u32) {
        if tex_id == WHITE_TEX_ID || tex_id == GLYPH_ATLAS_TEX_ID {
            return;
        }
        if let Some(spatial) = &mut self.spatial {
            spatial.forget_texture(tex_id);
        }
        self.textures.remove(&tex_id);
    }

    fn encode_commands(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        surface_view: Option<&wgpu::TextureView>,
        surface_w: u32,
        surface_h: u32,
        clear: Color,
        cmds: &[DrawCmd],
        vtx_len: u64,
        idx_len: u64,
        filter: PassFilter,
    ) -> Result<(), String> {
        let passes = plan_render_passes(cmds, clear);
        let mut globals_offset: u32 = 0;
        let mut custom_offset: u32 = 0;
        let mut custom_map_tex: u32 = WHITE_TEX_ID;

        let track_skipped_state = |pass_cmds: &[DrawCmd],
                                   globals_offset: &mut u32,
                                   custom_offset: &mut u32,
                                   custom_map_tex: &mut u32| {
            for cmd in pass_cmds {
                match *cmd {
                    DrawCmd::SetGlobals { byte_offset } => {
                        if byte_offset as u64 + DEFAULT_GLOBALS_BYTES <= self.globals_cap_bytes
                            && byte_offset % GLOBALS_ALIGN_BYTES == 0
                        {
                            *globals_offset = byte_offset;
                        }
                    }
                    DrawCmd::SetCustom {
                        byte_offset,
                        map_tex_id,
                    } => {
                        if byte_offset as u64 + CUSTOM_UBO_BYTES <= self.globals_cap_bytes
                            && byte_offset % GLOBALS_ALIGN_BYTES == 0
                        {
                            *custom_offset = byte_offset;
                        }
                        *custom_map_tex = map_tex_id;
                    }
                    _ => {}
                }
            }
        };

        for spec in passes {
            let pass_cmds = &cmds[spec.cmd_start..spec.cmd_end];
            if !filter.includes(spec.target_tex_id) {
                track_skipped_state(
                    pass_cmds,
                    &mut globals_offset,
                    &mut custom_offset,
                    &mut custom_map_tex,
                );
                continue;
            }
            let (pass_view, current_target_w, current_target_h) = if spec.target_tex_id == 0 {
                let Some(sv) = surface_view else {
                    track_skipped_state(
                        pass_cmds,
                        &mut globals_offset,
                        &mut custom_offset,
                        &mut custom_map_tex,
                    );
                    continue;
                };
                (sv, surface_w, surface_h)
            } else {
                match self.textures.get(&spec.target_tex_id) {
                    Some(entry) if entry.source == TextureSource::RenderTarget => {
                        (&entry.view, entry.width, entry.height)
                    }
                    _ => {
                        track_skipped_state(
                            pass_cmds,
                            &mut globals_offset,
                            &mut custom_offset,
                            &mut custom_map_tex,
                        );
                        continue;
                    }
                }
            };

            let load = match spec.clear {
                Some(color) => LoadOp::Clear(color),
                None => LoadOp::Load,
            };

            if matches!(pass_cmds.first(), Some(DrawCmd::BeginSpatial { .. })) {
                let spatial = self
                    .spatial
                    .as_ref()
                    .ok_or("spatial renderer is not prepared")?;
                spatial.encode(
                    &self.device,
                    encoder,
                    pass_view,
                    load,
                    spec.cmd_start,
                    filter,
                )?;
                continue;
            }
            if pass_cmds.is_empty() && spec.clear.is_none() {
                continue;
            }

            let mut pass = encoder.begin_render_pass(&RenderPassDescriptor {
                label: Some(if spec.target_tex_id == 0 {
                    "takten_frame_pass"
                } else {
                    "takten_offscreen_pass"
                }),
                color_attachments: &[Some(RenderPassColorAttachment {
                    view: pass_view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: Operations {
                        load,
                        store: StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                occlusion_query_set: None,
                timestamp_writes: None,
                multiview_mask: None,
            });

            let mut empty_scissor = false;
            let mut bound_shader: Option<u32> = None;
            let mut bound_tex: Option<u32> = None;
            let mut bound_vtx_offset: u64 = u64::MAX;
            let mut bound_custom_offset: Option<u32> = None;
            let mut bound_custom_map: Option<u32> = None;

            if vtx_len > 0 && idx_len > 0 {
                pass.set_bind_group(0, &self.globals_bg, &[globals_offset]);
                pass.set_vertex_buffer(0, self.vtx_buf.slice(0..vtx_len));
                bound_vtx_offset = 0;
                pass.set_index_buffer(self.idx_buf.slice(0..idx_len), IndexFormat::Uint32);
            }

            for cmd in spec.commands(cmds) {
                match *cmd {
                    DrawCmd::SetRenderTarget { .. } => {}
                    DrawCmd::BeginSpatial { .. }
                    | DrawCmd::LocalShadows { .. }
                    | DrawCmd::SpatialProbes { .. }
                    | DrawCmd::DrawSpatial { .. }
                    | DrawCmd::EndSpatial { .. } => {
                        return Err("spatial command outside a spatial view".into());
                    }
                    DrawCmd::ClearScissor => {
                        empty_scissor = false;
                        pass.set_scissor_rect(0, 0, current_target_w, current_target_h);
                    }
                    DrawCmd::Scissor { x, y, w, h } => {
                        match clamp_scissor(x, y, w, h, current_target_w, current_target_h) {
                            Some((cx, cy, cw, ch)) => {
                                empty_scissor = false;
                                pass.set_scissor_rect(cx, cy, cw, ch);
                            }
                            None => {
                                empty_scissor = true;
                            }
                        }
                    }
                    DrawCmd::SetGlobals { byte_offset } => {
                        if byte_offset as u64 + DEFAULT_GLOBALS_BYTES <= self.globals_cap_bytes
                            && byte_offset % GLOBALS_ALIGN_BYTES == 0
                        {
                            globals_offset = byte_offset;
                            if vtx_len > 0 && idx_len > 0 {
                                pass.set_bind_group(0, &self.globals_bg, &[globals_offset]);
                            }
                        }
                    }
                    DrawCmd::SetViewport { x, y, w, h } => {
                        if let Some((vx, vy, vw, vh)) =
                            clamp_viewport(x, y, w, h, current_target_w, current_target_h)
                        {
                            pass.set_viewport(vx, vy, vw, vh, 0.0, 1.0);
                        }
                    }
                    DrawCmd::SetCustom {
                        byte_offset,
                        map_tex_id,
                    } => {
                        if byte_offset as u64 + CUSTOM_UBO_BYTES <= self.globals_cap_bytes
                            && byte_offset % GLOBALS_ALIGN_BYTES == 0
                        {
                            custom_offset = byte_offset;
                        }
                        custom_map_tex = map_tex_id;
                    }
                    DrawCmd::DrawIndexed {
                        shader_id,
                        tex_id,
                        first_index,
                        index_count,
                        vertex_offset,
                    } => {
                        if empty_scissor || index_count == 0 || vtx_len == 0 || idx_len == 0 {
                            continue;
                        }
                        let Some(entry) = self.pipelines.get(&shader_id) else {
                            continue;
                        };
                        validate_draw_bounds(
                            first_index,
                            index_count,
                            vertex_offset,
                            entry.is_sdf,
                            vtx_len,
                            idx_len,
                        )?;
                        if bound_shader != Some(shader_id) {
                            pass.set_pipeline(&entry.pipeline);
                            bound_shader = Some(shader_id);
                            bound_tex = None;
                            bound_custom_offset = None;
                            bound_custom_map = None;
                        }
                        if entry.is_sdf {
                            let vtx_byte_off = vertex_offset as u64;
                            if bound_vtx_offset != vtx_byte_off {
                                pass.set_vertex_buffer(
                                    0,
                                    self.vtx_buf.slice(vtx_byte_off..vtx_len),
                                );
                                bound_vtx_offset = vtx_byte_off;
                            }
                            pass.draw_indexed(first_index..first_index + index_count, 0, 0..1);
                        } else {
                            if spec.target_tex_id != 0 && tex_id == spec.target_tex_id {
                                continue;
                            }
                            let Some(tex) = self.textures.get(&tex_id) else {
                                continue;
                            };
                            if bound_vtx_offset != 0 {
                                pass.set_vertex_buffer(0, self.vtx_buf.slice(0..vtx_len));
                                bound_vtx_offset = 0;
                            }
                            if bound_tex != Some(tex_id) {
                                pass.set_bind_group(1, &tex.bind_group, &[]);
                                bound_tex = Some(tex_id);
                            }
                            if entry.is_custom {
                                if bound_custom_offset != Some(custom_offset) {
                                    pass.set_bind_group(2, &self.custom_bg, &[custom_offset]);
                                    bound_custom_offset = Some(custom_offset);
                                }
                                let safe_map_id = if spec.target_tex_id != 0
                                    && custom_map_tex == spec.target_tex_id
                                {
                                    WHITE_TEX_ID
                                } else {
                                    custom_map_tex
                                };
                                let map_entry = self
                                    .textures
                                    .get(&safe_map_id)
                                    .or_else(|| self.textures.get(&WHITE_TEX_ID));
                                if let Some(mtex) = map_entry {
                                    if bound_custom_map != Some(safe_map_id) {
                                        pass.set_bind_group(3, &mtex.bind_group, &[]);
                                        bound_custom_map = Some(safe_map_id);
                                    }
                                }
                            }
                            pass.draw_indexed(
                                first_index..first_index + index_count,
                                vertex_offset,
                                0..1,
                            );
                        }
                    }
                }
            }
        }
        Ok(())
    }

    fn acquire_surface_with_retry(
        &mut self,
        pixel_w: u32,
        pixel_h: u32,
    ) -> Result<Option<wgpu::SurfaceTexture>, String> {
        match self.surface.get_current_texture() {
            CurrentSurfaceTexture::Success(tex) => Ok(Some(tex)),
            CurrentSurfaceTexture::Suboptimal(tex) => {
                drop(tex);
                self.reconfigure(pixel_w, pixel_h);
                match self.surface.get_current_texture() {
                    CurrentSurfaceTexture::Success(retry_tex)
                    | CurrentSurfaceTexture::Suboptimal(retry_tex) => Ok(Some(retry_tex)),
                    CurrentSurfaceTexture::Outdated
                    | CurrentSurfaceTexture::Lost
                    | CurrentSurfaceTexture::Timeout
                    | CurrentSurfaceTexture::Occluded => Ok(None),
                    CurrentSurfaceTexture::Validation => {
                        Err("surface acquisition retry failed with validation error".to_string())
                    }
                }
            }
            CurrentSurfaceTexture::Outdated | CurrentSurfaceTexture::Lost => {
                self.reconfigure(pixel_w, pixel_h);
                match self.surface.get_current_texture() {
                    CurrentSurfaceTexture::Success(retry_tex)
                    | CurrentSurfaceTexture::Suboptimal(retry_tex) => Ok(Some(retry_tex)),
                    CurrentSurfaceTexture::Outdated
                    | CurrentSurfaceTexture::Lost
                    | CurrentSurfaceTexture::Timeout
                    | CurrentSurfaceTexture::Occluded => Ok(None),
                    CurrentSurfaceTexture::Validation => {
                        Err("surface acquisition retry failed with validation error".to_string())
                    }
                }
            }
            CurrentSurfaceTexture::Timeout | CurrentSurfaceTexture::Occluded => Ok(None),
            CurrentSurfaceTexture::Validation => {
                Err("surface acquisition failed with validation error".to_string())
            }
        }
    }

    pub fn submit_frame(
        &mut self,
        clear: Color,
        ubo: &[u8],
        vtx: &[u8],
        idx: &[u8],
        raw_cmds: &[u32],
        cmd_count: u32,
        window_size: (u32, u32),
        canvas_size: (u32, u32),
    ) -> Result<Submission, String> {
        self.last_submission = None;
        let (width, height) = canvas_size;
        let max = self.device.limits().max_texture_dimension_2d;
        if width == 0 || height == 0 || width > max || height > max {
            return Err(format!(
                "invalid canvas {width}x{height}, device limit {max}"
            ));
        }
        let words = (cmd_count as usize) * 6;
        if raw_cmds.len() < words {
            return Err(format!(
                "command buffer truncated at cmd {}",
                raw_cmds.len() / 6
            ));
        }
        if ubo.len() as u64 > self.device.limits().max_storage_buffer_binding_size {
            return Err(format!(
                "frame storage exceeds device limit: {} bytes",
                ubo.len()
            ));
        }
        // Reuse the replay buffer. Only a successfully submitted frame can be captured.
        let (held, commands) = HeldCameras::split(raw_cmds[..words].as_chunks::<6>().0)?;
        self.last_cmds.clear();
        self.last_cmds.reserve(commands.len());
        for &command in commands {
            self.last_cmds.push(decode_cmd(command)?);
        }
        let result = self.render_frame(clear, ubo, vtx, idx, window_size, canvas_size);
        if let Some(spatial) = &mut self.spatial {
            match &result {
                Ok(_) => spatial.submitted(held),
                Err(_) => spatial.discard_frame(),
            }
        }
        self.last_submission = result.as_ref().ok().copied();
        result
    }

    // Viewports, scissors and UI all use canvas pixels. Resolve the complete
    // canvas once when its resolution differs from the OS drawable.
    fn prepare_canvas(&mut self, size: (u32, u32), surface: &Texture) {
        if size == (surface.width(), surface.height()) {
            self.canvas = None;
            return;
        }
        let (width, height) = size;
        if let Some(canvas) = &self.canvas {
            let texture = canvas.view.texture();
            if (texture.width(), texture.height()) == size {
                return;
            }
        }
        let view = self
            .canvas_texture(width, height, TextureUsages::TEXTURE_BINDING)
            .create_view(&TextureViewDescriptor::default());
        if let Some(canvas) = &mut self.canvas {
            canvas.view = view;
        } else {
            let blitter = TextureBlitterBuilder::new(&self.device, self.config.format)
                .sample_type(wgpu::FilterMode::Linear)
                .build();
            self.canvas = Some(ScaledCanvas { view, blitter });
        }
    }

    fn canvas_texture(&self, width: u32, height: u32, usage: TextureUsages) -> Texture {
        self.device.create_texture(&TextureDescriptor {
            label: Some("presentation canvas"),
            size: Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: TextureDimension::D2,
            format: self.config.format,
            usage: TextureUsages::RENDER_ATTACHMENT | TextureUsages::COPY_SRC | usage,
            view_formats: &[],
            texture_binding_view_dimension: None,
        })
    }

    fn canvas_size(&self) -> (u32, u32) {
        match &self.canvas {
            Some(canvas) => (
                canvas.view.texture().width(),
                canvas.view.texture().height(),
            ),
            None => (self.config.width, self.config.height),
        }
    }

    fn render_frame(
        &mut self,
        clear: Color,
        ubo: &[u8],
        vtx: &[u8],
        idx: &[u8],
        (pixel_w, pixel_h): (u32, u32),
        (width, height): (u32, u32),
    ) -> Result<Submission, String> {
        let error_scope = self.device.push_error_scope(ErrorFilter::Validation);
        let frame = self.acquire_surface_with_retry(pixel_w, pixel_h)?;
        let filter = if frame.is_some() {
            PassFilter::All
        } else {
            PassFilter::OffscreenOnly
        };
        let executing = frame.is_some()
            || self
                .last_cmds
                .iter()
                .any(|cmd| matches!(cmd, DrawCmd::SetRenderTarget { tex_id, .. } if *tex_id != 0));
        if executing && !ubo.is_empty() {
            self.ensure_globals_cap(ubo.len() as u64);
        }
        if let Some(spatial) = &mut self.spatial {
            spatial.prepare_frame(
                &self.device,
                &self.queue,
                &mut self.textures,
                &mut self.resource_revision,
                spatial::Frame {
                    buffer: &self.globals_buf,
                    custom: &self.custom_bg,
                    cmds: &self.last_cmds,
                    data: ubo,
                    filter,
                },
            )?;
        }
        // write_buffer allocates staging until the next submit. A fully
        // occluded window can skip every surface draw for many frames.
        if !executing {
            return Ok(Submission::OffscreenOnly);
        }
        if !ubo.is_empty() {
            self.queue.write_buffer(&self.globals_buf, 0, ubo);
        }
        if !vtx.is_empty() {
            self.ensure_vtx_cap(vtx.len() as u64);
            self.queue.write_buffer(&self.vtx_buf, 0, vtx);
        }
        if !idx.is_empty() {
            self.ensure_idx_cap(idx.len() as u64);
            self.queue.write_buffer(&self.idx_buf, 0, idx);
        }

        self.last_clear = clear;
        self.last_vtx_len = vtx.len() as u64;
        self.last_idx_len = idx.len() as u64;

        // Even when acquisition times out, publish one-shot offscreen bakes.
        {
            let surface = frame.as_ref().map(|frame| {
                self.prepare_canvas((width, height), &frame.texture);
                frame.texture.create_view(&TextureViewDescriptor::default())
            });
            let mut encoder = self
                .device
                .create_command_encoder(&CommandEncoderDescriptor {
                    label: Some("takten_frame_encoder"),
                });
            self.encode_commands(
                &mut encoder,
                surface
                    .as_ref()
                    .map(|view| self.canvas.as_ref().map_or(view, |canvas| &canvas.view)),
                width,
                height,
                self.last_clear,
                &self.last_cmds,
                self.last_vtx_len,
                self.last_idx_len,
                filter,
            )?;
            if let (Some(view), Some(canvas)) = (&surface, &self.canvas) {
                canvas
                    .blitter
                    .copy(&self.device, &mut encoder, &canvas.view, view);
            }
            self.queue.submit(std::iter::once(encoder.finish()));
        }
        if let Some(err) = pollster::block_on(error_scope.pop()) {
            return Err(format!("frame validation failed: {err}"));
        }
        if let Some(frame) = frame {
            self.queue.present(frame);
            Ok(Submission::Presented)
        } else {
            Ok(Submission::OffscreenOnly)
        }
    }

    fn map_readback(&self, staging: &Buffer) -> Result<wgpu::BufferView, String> {
        let slice = staging.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |res| {
            let _ = tx.send(res);
        });
        self.device
            .poll(wgpu::PollType::wait_indefinitely())
            .map_err(|e| format!("device poll failed during readback: {e}"))?;
        rx.recv()
            .map_err(|e| format!("readback map channel failed: {e}"))?
            .map_err(|e| format!("readback buffer map failed: {e}"))?;
        slice
            .get_mapped_range()
            .map_err(|e| format!("readback get_mapped_range failed: {e}"))
    }

    pub fn readback_rgba(&self, out: &mut [u8]) -> Result<(u32, u32), String> {
        if self.last_submission != Some(Submission::Presented) {
            return Err("the last frame did not present a surface".to_string());
        }
        let (w, h) = self.canvas_size();
        let unpadded_bpr = w * 4;
        let needed = (unpadded_bpr as usize)
            .checked_mul(h as usize)
            .ok_or_else(|| "readback size overflow".to_string())?;
        if out.len() < needed {
            return Err(format!(
                "readback buffer too small: {} bytes (need {needed} for {w}x{h})",
                out.len()
            ));
        }
        let align = wgpu::COPY_BYTES_PER_ROW_ALIGNMENT;
        let padded_bpr = unpadded_bpr.div_ceil(align) * align;

        let staging = self.device.create_buffer(&BufferDescriptor {
            label: Some("takten_readback_staging"),
            size: padded_bpr as u64 * h as u64,
            usage: BufferUsages::COPY_DST | BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });

        let error_scope = self.device.push_error_scope(ErrorFilter::Validation);
        let mut encoder = self
            .device
            .create_command_encoder(&CommandEncoderDescriptor {
                label: Some("takten_readback_encoder"),
            });
        // The scaled canvas already holds the submitted image. For a direct
        // swapchain frame, replay only the surface so one-shot bakes stay frozen.
        let replay;
        let target = if let Some(canvas) = &self.canvas {
            canvas.view.texture()
        } else {
            replay = self.canvas_texture(w, h, TextureUsages::empty());
            let view = replay.create_view(&TextureViewDescriptor::default());
            if let Err(e) = self.encode_commands(
                &mut encoder,
                Some(&view),
                w,
                h,
                self.last_clear,
                &self.last_cmds,
                self.last_vtx_len,
                self.last_idx_len,
                PassFilter::SurfaceOnly,
            ) {
                drop(encoder);
                let _ = pollster::block_on(error_scope.pop());
                return Err(e);
            }
            &replay
        };
        encoder.copy_texture_to_buffer(
            TexelCopyTextureInfo {
                texture: target,
                mip_level: 0,
                origin: Origin3d::ZERO,
                aspect: TextureAspect::All,
            },
            TexelCopyBufferInfo {
                buffer: &staging,
                layout: TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(padded_bpr),
                    rows_per_image: Some(h),
                },
            },
            Extent3d {
                width: w,
                height: h,
                depth_or_array_layers: 1,
            },
        );
        self.queue.submit(std::iter::once(encoder.finish()));
        if let Some(err) = pollster::block_on(error_scope.pop()) {
            return Err(format!("readback validation failed: {err}"));
        }

        let mapped = self.map_readback(&staging)?;
        let is_bgra = matches!(
            self.config.format,
            TextureFormat::Bgra8Unorm | TextureFormat::Bgra8UnormSrgb
        );
        for row in 0..h as usize {
            let src = &mapped
                [row * padded_bpr as usize..row * padded_bpr as usize + unpadded_bpr as usize];
            let dst = &mut out[row * unpadded_bpr as usize..(row + 1) * unpadded_bpr as usize];
            if is_bgra {
                for px in 0..w as usize {
                    let i = px * 4;
                    dst[i] = src[i + 2];
                    dst[i + 1] = src[i + 1];
                    dst[i + 2] = src[i];
                    dst[i + 3] = src[i + 3];
                }
            } else {
                dst.copy_from_slice(src);
            }
        }
        drop(mapped);
        staging.unmap();
        Ok((w, h))
    }

    pub fn readback_png(&self) -> Result<Vec<u8>, String> {
        let (w, h) = self.canvas_size();
        let mut rgba = vec![0u8; (w as usize) * (h as usize) * 4];
        let (rw, rh) = self.readback_rgba(&mut rgba)?;
        encode_png_rgba(&rgba, rw, rh)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn held_cameras_are_metadata_outside_the_render_pass_stream() {
        let commands = [[12, 4, 7, 0, 0, 0], [12, 5, 8, 0, 0, 0], [6, 9, 0, 1, 0, 0]];
        let (held, draws) = HeldCameras::split(&commands).unwrap();
        assert!(held.contains(4, 7));
        assert!(held.contains(5, 8));
        assert!(!held.contains(4, 8));
        assert_eq!(draws, &commands[2..]);
        assert!(HeldCameras::split(&[[12, 0, 7, 0, 0, 0]]).is_err());
        assert!(decode_cmd(commands[0]).is_err());
    }

    #[test]
    fn selection_commands_require_a_complete_palette_and_bounded_jump() {
        assert!(decode_cmd([9, 0, 0, 0, 0, 0]).is_ok());
        assert!(decode_cmd([9, 64, 3, 12, 64, 0]).is_ok());
        for invalid in [
            [9, 0, 1, 1, 1, 0],
            [9, 64, 2, 1, 1, 0],
            [9, 64, 1, 1, 5, 0],
            [9, 64, 1, 1, 128, 0],
            [9, 64, 1, 1, 1, 1],
        ] {
            assert!(decode_cmd(invalid).is_err(), "{invalid:?}");
        }
    }

    #[test]
    fn spatial_lighting_commands_bound_the_local_depth_arrays() {
        let shadows = |count, point: u32| decode_cmd([10, 256, count, point | (512 << 16), 72, 2]);
        assert!(shadows(24, 24).is_ok());
        assert!(shadows(0x8000_0007, 6).is_ok());
        assert!(shadows(4, 0).is_ok());
        assert!(decode_cmd([10, 256, 6, 128 << 16 | 6, 72, 2]).is_ok());
        assert!(decode_cmd([10, 256, 7, 256 << 16 | 6, 72, 2]).is_ok());
        assert!(decode_cmd([10, 256, 6, 2048 << 16 | 6, 72, 2]).is_err());
        assert!(shadows(4, 4).is_err());
        assert!(shadows(0, 0).is_err());
        assert!(shadows(1, 2).is_err());
        assert!(shadows(25, 25).is_err());
        assert!(shadows(5, 0).is_err());
        assert!(shadows(23, 22).is_err());
        assert!(shadows(u32::MAX, 0).is_err());
        assert!(decode_cmd([11, 19, 0, 0, 0, 0]).is_ok());
    }

    #[test]
    fn decodes_draw_scissor_and_clear_commands() {
        assert_eq!(
            decode_cmd([CMD_DRAW_INDEXED, 2, 7, 12, 6, 4]).unwrap(),
            DrawCmd::DrawIndexed {
                shader_id: 2,
                tex_id: 7,
                first_index: 12,
                index_count: 6,
                vertex_offset: 4,
            }
        );
        assert_eq!(
            decode_cmd([CMD_SCISSOR, 10, 20, 300, 400, 0]).unwrap(),
            DrawCmd::Scissor {
                x: 10,
                y: 20,
                w: 300,
                h: 400,
            }
        );
        assert_eq!(
            decode_cmd([CMD_CLEAR_SCISSOR, 0, 0, 0, 0, 0]).unwrap(),
            DrawCmd::ClearScissor
        );
        assert_eq!(
            decode_cmd([CMD_SET_CUSTOM, 1280, 9, 0, 0, 0]).unwrap(),
            DrawCmd::SetCustom {
                byte_offset: 1280,
                map_tex_id: 9,
            }
        );
        assert_eq!(
            decode_cmd([CMD_SET_RENDER_TARGET, 42, 0x112233ff, 1, 0, 0]).unwrap(),
            DrawCmd::SetRenderTarget {
                tex_id: 42,
                clear_rgba: 0x112233ff,
                should_clear: true,
            }
        );
        assert_eq!(
            decode_cmd([CMD_SET_RENDER_TARGET, 0, 0, 0, 0, 0]).unwrap(),
            DrawCmd::SetRenderTarget {
                tex_id: 0,
                clear_rgba: 0,
                should_clear: false,
            }
        );
        assert!(decode_cmd([99, 0, 0, 0, 0, 0]).is_err());
    }

    #[test]
    fn clamps_scissor_and_viewport_to_target_bounds() {
        assert_eq!(
            clamp_scissor(10, 20, 500, 500, 400, 300),
            Some((10, 20, 390, 280))
        );
        assert_eq!(clamp_scissor(400, 0, 10, 10, 400, 300), None);
        assert_eq!(clamp_scissor(0, 0, 0, 10, 400, 300), None);

        // Offscreen render target viewport clamping (e.g. 64x64 portrait RT)
        assert_eq!(
            clamp_viewport(0, 0, 1280, 720, 64, 64),
            Some((0.0, 0.0, 64.0, 64.0))
        );
        assert_eq!(
            clamp_viewport(16, 32, 100, 100, 64, 64),
            Some((16.0, 32.0, 48.0, 32.0))
        );
        assert_eq!(clamp_viewport(0, 0, 0, 64, 64, 64), None);
        assert_eq!(clamp_viewport(0, 0, 64, 64, 0, 64), None);
    }

    #[test]
    fn unpacks_rgba_u32_and_plans_sequential_render_passes() {
        let c = color_from_rgba_u32(0xff804000);
        assert!((c.r - 1.0).abs() < 1e-6);
        assert!((c.g - (128.0 / 255.0)).abs() < 1e-6);
        assert!((c.b - (64.0 / 255.0)).abs() < 1e-6);
        assert!((c.a - 0.0).abs() < 1e-6);

        let default_clear = Color {
            r: 0.1,
            g: 0.2,
            b: 0.3,
            a: 1.0,
        };

        // Empty command stream produces single surface clear pass.
        let empty = plan_render_passes(&[], default_clear);
        assert_eq!(
            empty,
            vec![PassSpec {
                target_tex_id: 0,
                clear: Some(default_clear),
                cmd_start: 0,
                cmd_end: 0,
                viewport: None,
                scissor: None,
            }]
        );

        // Leading SetRenderTarget starts directly on offscreen target (no wasted surface pass),
        // then switches back to main surface (0) for PostShader + UI.
        let draw = DrawCmd::DrawIndexed {
            shader_id: 1,
            tex_id: 2,
            first_index: 0,
            index_count: 6,
            vertex_offset: 0,
        };
        let post_cmds = [
            DrawCmd::SetRenderTarget {
                tex_id: 10,
                clear_rgba: 0x000000ff,
                should_clear: true,
            },
            draw,
            DrawCmd::SetRenderTarget {
                tex_id: 0,
                clear_rgba: 0x00000000,
                should_clear: false,
            },
            draw,
        ];
        let passes = plan_render_passes(&post_cmds, default_clear);
        assert_eq!(passes.len(), 2);
        assert_eq!(passes[0].target_tex_id, 10);
        assert!(passes[0].clear.is_some());
        assert_eq!((passes[0].cmd_start, passes[0].cmd_end), (1, 2));
        assert_eq!(passes[1].target_tex_id, 0);
        assert_eq!(passes[1].clear, None);
        assert_eq!((passes[1].cmd_start, passes[1].cmd_end), (3, 4));

        // Offscreen-only stream appends a default clear pass on surface 0 so swapchain is valid.
        let offscreen_only = [
            DrawCmd::SetRenderTarget {
                tex_id: 11,
                clear_rgba: 0,
                should_clear: true,
            },
            draw,
        ];
        let passes_off = plan_render_passes(&offscreen_only, default_clear);
        assert_eq!(passes_off.len(), 2);
        assert_eq!(passes_off[0].target_tex_id, 11);
        assert_eq!(passes_off[1].target_tex_id, 0);
        assert_eq!(passes_off[1].clear, Some(default_clear));
    }

    #[test]
    fn spatial_views_preserve_2d_clipping_until_a_target_switch() {
        let viewport = DrawCmd::SetViewport {
            x: 4,
            y: 8,
            w: 96,
            h: 32,
        };
        let clip = DrawCmd::Scissor {
            x: 4,
            y: 8,
            w: 24,
            h: 16,
        };
        let begin = DrawCmd::BeginSpatial {
            byte_offset: 256,
            x: 8,
            y: 8,
            w: 16,
            h: 16,
        };
        let end = decode_cmd([CMD_END_SPATIAL, 0, 0, 0, 0, 0]).unwrap();
        let hud = DrawCmd::DrawIndexed {
            shader_id: 1,
            tex_id: 0,
            first_index: 0,
            index_count: 6,
            vertex_offset: 0,
        };
        let cmds = [
            viewport,
            clip,
            begin,
            end,
            begin,
            end,
            hud,
            DrawCmd::ClearScissor,
            begin,
            end,
            hud,
            DrawCmd::SetRenderTarget {
                tex_id: 5,
                clear_rgba: 0,
                should_clear: true,
            },
            hud,
        ];
        let passes = plan_render_passes(&cmds, Color::BLACK);
        let hud_commands = |pass: &PassSpec| pass.commands(&cmds).copied().collect::<Vec<_>>();
        assert_eq!(
            hud_commands(&passes[3]),
            [viewport, clip, hud, DrawCmd::ClearScissor]
        );
        assert_eq!(hud_commands(&passes[5]), [viewport, hud]);
        assert_eq!(hud_commands(&passes[6]), [hud]);
    }

    #[test]
    fn pass_filter_separates_offscreen_and_surface_passes() {
        assert!(PassFilter::All.includes(0));
        assert!(PassFilter::All.includes(12));
        assert!(!PassFilter::OffscreenOnly.includes(0));
        assert!(PassFilter::OffscreenOnly.includes(12));
        assert!(PassFilter::SurfaceOnly.includes(0));
        assert!(!PassFilter::SurfaceOnly.includes(12));
    }

    #[test]
    fn validates_draw_indexed_bounds_for_std_and_sdf() {
        assert!(validate_draw_bounds(0, 6, 0, false, 4 * VERTEX_STRIDE_STD, 6 * 4).is_ok());
        assert!(validate_draw_bounds(0, 7, 0, false, 4 * VERTEX_STRIDE_STD, 6 * 4).is_err());
        assert!(validate_draw_bounds(u32::MAX, 1, 0, false, 4 * VERTEX_STRIDE_STD, 6 * 4).is_err());
        assert!(validate_draw_bounds(0, 6, 0, false, 16, 6 * 4).is_err());

        assert!(validate_draw_bounds(0, 6, 0, true, VERTEX_STRIDE_UI_SDF, 6 * 4).is_ok());
        assert!(validate_draw_bounds(0, 6, -4, true, VERTEX_STRIDE_UI_SDF * 2, 6 * 4).is_err());
        assert!(
            validate_draw_bounds(
                0,
                6,
                VERTEX_STRIDE_UI_SDF as i32,
                true,
                VERTEX_STRIDE_UI_SDF,
                6 * 4
            )
            .is_err()
        );
    }

    #[test]
    fn naga_validates_custom_vertex_wgsl() {
        let module = wgpu::naga::front::wgsl::parse_str(CUSTOM_VS_WGSL)
            .expect("CUSTOM_VS_WGSL should parse");
        let mut validator = wgpu::naga::valid::Validator::new(
            wgpu::naga::valid::ValidationFlags::all(),
            wgpu::naga::valid::Capabilities::all(),
        );
        validator
            .validate(&module)
            .expect("CUSTOM_VS_WGSL should validate");
    }
}
