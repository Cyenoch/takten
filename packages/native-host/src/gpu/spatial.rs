//! Resident spatial resources. A view consumes the same command and upload streams as 2D.
mod decals;
mod inspection;
mod outlines;
mod post;
mod shadows;

use super::{
    DrawCmd, GpuState, HeldCameras, PassFilter, TextureEntry, TextureSource, clamp_scissor,
};
use shadows::{LocalShadows, ShadowLayout};
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    num::NonZeroU64,
    sync::Arc,
};
use wgpu::util::{BufferInitDescriptor, DeviceExt, TextureBlitter, TextureBlitterBuilder};
use wgpu::*;

const COLOR: TextureFormat = TextureFormat::Rgba16Float;
const SILHOUETTE: TextureFormat = TextureFormat::R8Unorm;
const DEPTH: TextureFormat = TextureFormat::Depth32Float;
const VIEW_BYTES: u64 = 256;
const BLEND: u32 = 7;
const CAST: u32 = 8;
const SHADOW_ONLY: u32 = 16;
const READ_COLOR: u32 = 32;
const READ_DEPTH: u32 = 64;
const READS: u32 = READ_COLOR | READ_DEPTH;
const STREAM_MESH: u32 = 1 << 31;
const INSPECT_SURFACE: u32 = 1 << 28;
const INSPECT_GEOMETRY: u32 = 1 << 27;
const LIGHT_COUNT: u32 = INSPECT_GEOMETRY - 1;

struct Mesh {
    revision: u64,
    layout: u32,
    binding: VertexBinding,
    joints: Box<[u16]>,
    vertices: BindGroup,
    indices: Buffer,
    range: std::ops::Range<u32>,
    base_vertex: i32,
}

fn vertex_stride(layout: u32) -> usize {
    (36 + (layout & 1) * 16
        + ((layout >> 1) & 1) * 24
        + ((layout >> 2) & 1) * 24
        + ((layout >> 3) & 1) * 4
        + ((layout >> 4) & 1) * 4) as usize
}

fn validate_mesh(vertices: &[u8], indices: &[u8], layout: u32) -> Result<u32, String> {
    let stride = vertex_stride(layout);
    if layout > 31 || vertices.is_empty() || !vertices.len().is_multiple_of(stride) {
        return Err(format!(
            "invalid vertex layout {layout} or byte length {}",
            vertices.len()
        ));
    }
    validate_indices(vertices.len() / stride, indices)
}

fn validate_indices(count: usize, indices: &[u8]) -> Result<u32, String> {
    if indices.is_empty() || !indices.len().is_multiple_of(12) {
        return Err(format!(
            "expected indexed triangles, received {} bytes",
            indices.len()
        ));
    }
    for &bytes in indices.as_chunks::<4>().0 {
        let index = u32::from_le_bytes(bytes);
        if index as usize >= count {
            return Err(format!("index {index} exceeds {count} vertices"));
        }
    }
    u32::try_from(indices.len() / 4).map_err(|_| "too many indices".into())
}

#[derive(Default)]
struct Influences {
    ids: [u16; 4],
    count: u8,
}

#[derive(Clone, Default)]
struct VertexBinding {
    count: usize,
    skin: Option<Arc<[Influences]>>,
}

impl VertexBinding {
    fn new(vertices: &[u8], layout: u32) -> Self {
        let stride = vertex_stride(layout);
        let skin = (layout & 1 != 0).then(|| {
            vertices
                .chunks_exact(stride)
                .map(|vertex| {
                    let ids = vertex[36..44].as_chunks::<2>().0;
                    let weights = vertex[44..52].as_chunks::<2>().0;
                    let mut result = Influences::default();
                    for (&joint, &weight) in ids.iter().zip(weights) {
                        if weight != [0; 2] {
                            result.ids[result.count as usize] = u16::from_le_bytes(joint);
                            result.count += 1;
                        }
                    }
                    result
                })
                .collect()
        });
        Self {
            count: vertices.len() / stride,
            skin,
        }
    }

    // A newly selected index set may reference different shadow-casting joints.
    fn joints(&self, indices: &[u8]) -> Box<[u16]> {
        let Some(skin) = &self.skin else {
            return Box::default();
        };
        let mut joints = BTreeSet::<u16>::new();
        for &bytes in indices.as_chunks::<4>().0 {
            let influence = &skin[u32::from_le_bytes(bytes) as usize];
            joints.extend(&influence.ids[..influence.count as usize]);
        }
        joints.into_iter().collect()
    }
}

// A transient mesh points at two words between its packed vertices and indices.
// Draw directly from the uploaded bytes, including during readback replay.
fn stream_ranges(data: &[u8], id: u32) -> Result<(i32, std::ops::Range<u32>), String> {
    let header = id & !STREAM_MESH;
    let at = header as usize * 4;
    let words: &[u32; 2] = data
        .get(at..at + 8)
        .and_then(|bytes| bytemuck::try_from_bytes(bytes).ok())
        .ok_or_else(|| format!("invalid stream header at {at}"))?;
    let vertices = data
        .get(words[0] as usize * 36..at)
        .ok_or("invalid stream vertex range")?;
    let indices = data
        .get(at + 8..at + 8 + words[1] as usize * 4)
        .ok_or("invalid stream index range")?;
    validate_mesh(vertices, indices, 0)?;
    let first = header + 2;
    Ok((words[0] as i32, first..first + words[1]))
}

struct Layouts {
    frame: BindGroupLayout,
    scene: BindGroupLayout,
    material: BindGroupLayout,
    mesh: BindGroupLayout,
    geometry: PipelineLayout,
    fullscreen: PipelineLayout,
    composite: BindGroupLayout,
    shadow: PipelineLayout,
}

fn binding(binding: u32, visibility: ShaderStages, ty: BindingType) -> BindGroupLayoutEntry {
    BindGroupLayoutEntry {
        binding,
        visibility,
        ty,
        count: None,
    }
}

fn sampled(binding_index: u32, depth: bool, array: bool) -> BindGroupLayoutEntry {
    binding(
        binding_index,
        ShaderStages::FRAGMENT,
        BindingType::Texture {
            sample_type: if depth {
                TextureSampleType::Depth
            } else {
                TextureSampleType::Float { filterable: true }
            },
            view_dimension: if array {
                TextureViewDimension::D2Array
            } else {
                TextureViewDimension::D2
            },
            multisampled: false,
        },
    )
}

fn sampler_layout(binding_index: u32, compare: bool) -> BindGroupLayoutEntry {
    binding(
        binding_index,
        ShaderStages::FRAGMENT,
        BindingType::Sampler(if compare {
            SamplerBindingType::Comparison
        } else {
            SamplerBindingType::Filtering
        }),
    )
}

impl Layouts {
    fn new(device: &Device) -> Self {
        let storage = BindingType::Buffer {
            ty: BufferBindingType::Storage { read_only: true },
            has_dynamic_offset: false,
            min_binding_size: None,
        };
        let frame = device.create_bind_group_layout(&BindGroupLayoutDescriptor {
            label: Some("spatial frame"),
            entries: &[
                binding(
                    0,
                    ShaderStages::VERTEX_FRAGMENT,
                    BindingType::Buffer {
                        ty: BufferBindingType::Uniform,
                        has_dynamic_offset: true,
                        min_binding_size: NonZeroU64::new(VIEW_BYTES),
                    },
                ),
                binding(1, ShaderStages::VERTEX_FRAGMENT, storage),
            ],
        });
        let scene = device.create_bind_group_layout(&BindGroupLayoutDescriptor {
            label: Some("spatial lighting and opaque inputs"),
            entries: &[
                sampled(0, false, false),
                sampled(1, false, false),
                sampler_layout(2, false),
                sampled(3, true, false),
                sampler_layout(4, true),
                sampled(5, false, false),
                sampled(6, true, false),
                sampler_layout(7, false),
                sampled(9, false, true),
                sampled(10, true, true),
                sampled(11, true, true),
                binding(12, ShaderStages::FRAGMENT, storage),
                sampled(13, false, true),
            ],
        });
        let composite = device.create_bind_group_layout(&BindGroupLayoutDescriptor {
            label: Some("spatial composite inputs"),
            entries: &[
                sampled(5, false, false),
                sampled(6, true, false),
                sampler_layout(7, false),
                sampled(8, false, false),
                sampled(16, false, false),
                sampled(17, false, false),
                sampler_layout(18, false),
            ],
        });
        let slots: Vec<_> = (0..7)
            .flat_map(|i| {
                [
                    sampled(i * 2, false, i == 6),
                    sampler_layout(i * 2 + 1, false),
                ]
            })
            .collect();
        let material = device.create_bind_group_layout(&BindGroupLayoutDescriptor {
            label: Some("spatial material"),
            entries: &slots,
        });
        let mesh = device.create_bind_group_layout(&BindGroupLayoutDescriptor {
            label: Some("spatial mesh"),
            entries: &[binding(0, ShaderStages::VERTEX, storage)],
        });
        let layout = |label, groups: &[Option<&BindGroupLayout>]| {
            device.create_pipeline_layout(&PipelineLayoutDescriptor {
                label: Some(label),
                bind_group_layouts: groups,
                immediate_size: 0,
            })
        };
        let geometry = layout(
            "spatial geometry",
            &[Some(&frame), Some(&scene), Some(&material), Some(&mesh)],
        );
        let fullscreen = layout("spatial fullscreen", &[Some(&frame), Some(&scene)]);
        let shadow = layout(
            "spatial shadow",
            &[Some(&frame), None, Some(&material), Some(&mesh)],
        );
        Self {
            frame,
            scene,
            material,
            mesh,
            geometry,
            fullscreen,
            composite,
            shadow,
        }
    }

    fn mesh_group(&self, device: &Device, buffer: &Buffer) -> BindGroup {
        device.create_bind_group(&BindGroupDescriptor {
            label: Some("spatial mesh"),
            layout: &self.mesh,
            entries: &[BindGroupEntry {
                binding: 0,
                resource: buffer.as_entire_binding(),
            }],
        })
    }

    fn frame_group(&self, device: &Device, buffer: &Buffer) -> BindGroup {
        device.create_bind_group(&BindGroupDescriptor {
            label: Some("spatial view and instance stream"),
            layout: &self.frame,
            entries: &[
                BindGroupEntry {
                    binding: 0,
                    resource: BindingResource::Buffer(BufferBinding {
                        buffer,
                        offset: 0,
                        size: NonZeroU64::new(VIEW_BYTES),
                    }),
                },
                BindGroupEntry {
                    binding: 1,
                    resource: buffer.as_entire_binding(),
                },
            ],
        })
    }
}

fn blend(mode: u32) -> Option<BlendState> {
    let mut blend = BlendState::PREMULTIPLIED_ALPHA_BLENDING;
    match mode {
        0 => return None,
        1 => {}
        // Additive RGB still uses source-over alpha coverage.
        2 => blend.color.dst_factor = BlendFactor::One,
        3 => blend.color.src_factor = BlendFactor::Dst,
        4 => blend.color.dst_factor = BlendFactor::OneMinusSrc,
        5 => {
            blend.color.src_factor = BlendFactor::Zero;
            blend.alpha.src_factor = BlendFactor::Zero;
        }
        6 => {
            blend.color.operation = BlendOperation::ReverseSubtract;
            blend.color.dst_factor = BlendFactor::One;
        }
        _ => unreachable!(),
    }
    Some(blend)
}

fn depth_state(write: bool, compare: CompareFunction) -> DepthStencilState {
    DepthStencilState {
        format: DEPTH,
        depth_write_enabled: Some(write),
        depth_compare: Some(compare),
        stencil: Default::default(),
        bias: Default::default(),
    }
}

fn pipeline(
    device: &Device,
    shader: &ShaderModule,
    layout: &PipelineLayout,
    vertex: &str,
    fragment: &str,
    color: Option<(TextureFormat, u32)>,
    depth_stencil: Option<DepthStencilState>,
) -> RenderPipeline {
    pipeline_stages(
        device,
        layout,
        (shader, vertex),
        (shader, fragment),
        color,
        depth_stencil,
    )
}

fn pipeline_stages(
    device: &Device,
    layout: &PipelineLayout,
    (vs, vertex): (&ShaderModule, &str),
    (fs, fragment): (&ShaderModule, &str),
    color: Option<(TextureFormat, u32)>,
    depth_stencil: Option<DepthStencilState>,
) -> RenderPipeline {
    let targets = [
        color.map(|(format, mode)| ColorTargetState {
            format,
            blend: blend(mode),
            write_mask: ColorWrites::ALL,
        }),
        color
            .filter(|(format, _)| *format == COLOR && depth_stencil.is_some())
            .map(|(_, mode)| ColorTargetState {
                format: SILHOUETTE,
                blend: None,
                // Transparent overlays read opaque depth and leave its visibility mask intact.
                write_mask: if mode == 0 {
                    ColorWrites::RED
                } else {
                    ColorWrites::empty()
                },
            }),
    ];
    device.create_render_pipeline(&RenderPipelineDescriptor {
        label: Some(fragment),
        layout: Some(layout),
        vertex: VertexState {
            module: vs,
            entry_point: Some(vertex),
            buffers: &[],
            compilation_options: Default::default(),
        },
        fragment: Some(FragmentState {
            module: fs,
            entry_point: Some(fragment),
            compilation_options: Default::default(),
            targets: &targets[..targets.iter().flatten().count()],
        }),
        primitive: PrimitiveState::default(),
        depth_stencil,
        multisample: MultisampleState::default(),
        multiview_mask: None,
        cache: None,
    })
}

struct Pipelines {
    color: [Option<RenderPipeline>; 7],
    outline: Option<RenderPipeline>,
    sun: RenderPipeline,
    local: RenderPipeline,
}
const ALL_MODES: u32 = (1 << 7) - 1;

fn program_pipelines(
    device: &Device,
    shader: &ShaderModule,
    layouts: &Layouts,
    modes: u32,
) -> Pipelines {
    let color = std::array::from_fn(|mode| {
        if modes & (1 << mode) == 0 {
            return None;
        }
        Some(pipeline(
            device,
            shader,
            &layouts.geometry,
            "spatialVertex",
            "spatialFragment",
            Some((COLOR, mode as u32)),
            Some(depth_state(mode == 0, CompareFunction::GreaterEqual)),
        ))
    });
    let shadow = |vertex| {
        pipeline(
            device,
            shader,
            &layouts.shadow,
            vertex,
            "shadowFragment",
            None,
            Some(depth_state(true, CompareFunction::LessEqual)),
        )
    };
    Pipelines {
        color,
        outline: (modes & 1 != 0).then(|| {
            pipeline(
                device,
                shader,
                &layouts.shadow,
                "outlineVertex",
                "outlineFragment",
                Some((outlines::FIELD, 0)),
                Some(depth_state(true, CompareFunction::GreaterEqual)),
            )
        }),
        sun: shadow("shadowVertex"),
        local: shadow("localShadowVertex"),
    }
}

#[derive(Clone, Copy, Hash, PartialEq, Eq)]
struct MaterialKey {
    textures: [u32; 7],
    samplers: u32,
}

#[derive(Clone, Copy, Hash, PartialEq, Eq)]
struct TargetKey {
    width: u32,
    height: u32,
    shadow: u32,
}

#[derive(Clone, Copy, Hash, PartialEq, Eq)]
struct ViewKey {
    target: TargetKey,
    sky: u32,
    environment: u32,
    baked_shadow: u32,
    local: Option<ShadowLayout>,
    probes: u32,
    decals: u64,
}

// Store one resolved record per draw. The frame buffer can also contain large
// palettes and vertex streams, so its byte offsets make poor table indices.
struct PreparedDraw {
    mesh: u32,
    first_index: u32,
    index_count: u32,
    first: u32,
    count: u32,
    flags: u32,
    program: u32,
    shadow_program: u32,
    material: MaterialKey,
}

struct PreparedView {
    prepare_decals: u32,
    key: ViewKey,
    destination: u32,
    byte_offset: u32,
    face_offset: u32,
    force_full: bool,
    lights: LightTable,
    x: u32,
    y: u32,
    reads: u32,
    draws: std::ops::Range<usize>,
    selection: Option<outlines::Selection>,
    post: post::Plan,
}

// Keep room for changes in visibility. Only scan the cache after significant
// churn, using the complete previous frame across all cameras as the live set.
fn trim_materials<T>(materials: &mut HashMap<MaterialKey, T>, draws: &mut Vec<PreparedDraw>) {
    let budget = draws.len() + 512;
    if materials.len() > budget {
        let live: HashSet<_> = draws.iter().map(|draw| &draw.material).collect();
        materials.retain(|key, _| live.contains(key));
    }
    if materials.capacity() > 4 * budget {
        materials.shrink_to(budget);
    }
    if draws.capacity() > 4 * budget {
        draws.shrink_to(budget);
    }
}

struct Targets {
    reads: u32,
    color: TextureView,
    silhouette: TextureView,
    depth: TextureView,
    shadow: TextureView,
    opaque_color: Option<TextureView>,
    opaque_depth: Option<TextureView>,
}

struct SceneBindings {
    probes: Buffer,
    lighting: BindGroup,
    transparent: Option<BindGroup>,
}

pub(super) struct Frame<'a> {
    pub buffer: &'a Buffer,
    pub custom: &'a BindGroup,
    pub cmds: &'a [DrawCmd],
    pub data: &'a [u8],
    pub filter: PassFilter,
}

pub(super) struct Spatial {
    layouts: Layouts,
    outlines: outlines::Outlines,
    programs: HashMap<u32, Pipelines>,
    sky: RenderPipeline,
    post: post::Post,
    meshes: HashMap<u32, Mesh>,
    streams: HashMap<u32, Mesh>,
    stream_group: BindGroup,
    materials: HashMap<MaterialKey, BindGroup>,
    samplers: HashMap<u32, Sampler>,
    shadow_sampler: Sampler,
    image_pipeline: RenderPipeline,
    decal_pipeline: RenderPipeline,
    decals: HashMap<u64, decals::DecalPages>,
    material_images: HashMap<u32, TextureView>,
    color_downsample: TextureBlitter,
    data_downsample: TextureBlitter,
    fallback_depth: TextureView,
    fallback_array: TextureView,
    probes: HashMap<u32, Buffer>,
    frame_buffer: Buffer,
    frame_bytes: u64,
    frame_group: BindGroup,
    draws: Vec<PreparedDraw>,
    views: HashMap<usize, PreparedView>,
    targets: HashMap<TargetKey, Targets>,
    scenes: HashMap<ViewKey, SceneBindings>,
    shadows: HashMap<ShadowLayout, LocalShadows>,
    casters: shadows::Casters,
}

fn texture(
    device: &Device,
    label: &str,
    format: TextureFormat,
    width: u32,
    height: u32,
    usage: TextureUsages,
) -> TextureView {
    device
        .create_texture(&TextureDescriptor {
            label: Some(label),
            size: Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: TextureDimension::D2,
            format,
            usage: usage | TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
            texture_binding_view_dimension: None,
        })
        .create_view(&TextureViewDescriptor::default())
}

fn image_view(
    textures: &HashMap<u32, TextureEntry>,
    id: u32,
    color: bool,
    array: bool,
) -> Result<TextureView, String> {
    let entry = textures
        .get(&id)
        .ok_or_else(|| format!("missing spatial texture {id}"))?;
    if !array && entry.texture.depth_or_array_layers() > 1 {
        return Err(format!("texture array {id} used in a 2D slot"));
    }
    Ok(entry.texture.create_view(&TextureViewDescriptor {
        format: Some(if color && entry.source != TextureSource::RenderTarget {
            TextureFormat::Rgba8UnormSrgb
        } else {
            entry.texture.format()
        }),
        dimension: Some(if array {
            TextureViewDimension::D2Array
        } else {
            TextureViewDimension::D2
        }),
        ..Default::default()
    }))
}

fn validate_baked_shadow(id: u32, source: TextureSource, size: Extent3d) -> Result<(), String> {
    let side = size.width;
    if source != TextureSource::Layers
        || side != size.height
        || !(32..=2048).contains(&side)
        || !side.is_multiple_of(32)
        || size.depth_or_array_layers > 256
    {
        return Err(format!(
            "Light3D.bakedShadow texture {id}: expected square .layers.png pages, side 32..=2048 in steps of 32 and at most 256 layers, got {size:?}"
        ));
    }
    Ok(())
}

fn image(binding: u32, view: &TextureView) -> BindGroupEntry<'_> {
    BindGroupEntry {
        binding,
        resource: BindingResource::TextureView(view),
    }
}
fn sampling(binding: u32, sampler: &Sampler) -> BindGroupEntry<'_> {
    BindGroupEntry {
        binding,
        resource: BindingResource::Sampler(sampler),
    }
}

fn sampler(device: &Device, key: u32) -> Sampler {
    let mode = |v: u32| match v & 3 {
        1 => AddressMode::Repeat,
        2 => AddressMode::MirrorRepeat,
        _ => AddressMode::ClampToEdge,
    };
    let filter = if key & 16 == 0 {
        FilterMode::Linear
    } else {
        FilterMode::Nearest
    };
    device.create_sampler(&SamplerDescriptor {
        label: Some("spatial sampling"),
        address_mode_u: mode(key),
        address_mode_v: mode(key >> 2),
        mag_filter: filter,
        min_filter: filter,
        mipmap_filter: if filter == FilterMode::Linear {
            MipmapFilterMode::Linear
        } else {
            MipmapFilterMode::Nearest
        },
        ..Default::default()
    })
}

impl GpuState {
    pub fn prepare_spatial(
        &mut self,
        program: u32,
        source: &str,
        modes: u32,
    ) -> Result<(), String> {
        if modes == 0 || modes & !ALL_MODES != 0 || (program == 0 && modes != ALL_MODES) {
            return Err(format!(
                "spatial program {program}: invalid pipeline mask {modes}"
            ));
        }
        if let Some(set) = self.spatial.as_ref().and_then(|s| s.programs.get(&program)) {
            if set
                .color
                .iter()
                .enumerate()
                .any(|(i, p)| p.is_none() && modes & (1 << i) != 0)
            {
                return Err(format!(
                    "spatial program {program} is missing requested modes {modes}"
                ));
            }
            return Ok(());
        }
        let scope = self.device.push_error_scope(ErrorFilter::Validation);
        let shader = self.device.create_shader_module(ShaderModuleDescriptor {
            label: Some("takten spatial program"),
            source: ShaderSource::Wgsl(source.into()),
        });
        if let Some(error) = pollster::block_on(scope.pop()) {
            return Err(format!("spatial program {program}: {error}"));
        }
        let scope = self.device.push_error_scope(ErrorFilter::Validation);
        if program == 0 {
            let spatial = Spatial::new(self, &shader);
            if let Some(error) = pollster::block_on(scope.pop()) {
                return Err(format!("spatial pipelines: {error}"));
            }
            self.spatial = Some(spatial);
        } else {
            let spatial = self
                .spatial
                .as_mut()
                .ok_or("prepare the spatial renderer before registering a program")?;
            let pipelines = program_pipelines(&self.device, &shader, &spatial.layouts, modes);
            if let Some(error) = pollster::block_on(scope.pop()) {
                return Err(format!("spatial program {program} pipeline: {error}"));
            }
            spatial.programs.insert(program, pipelines);
        }
        Ok(())
    }

    pub fn upload_spatial_mesh(
        &mut self,
        id: u32,
        vertices: &[u8],
        indices: &[u8],
        layout: u32,
    ) -> Result<(), String> {
        if id & STREAM_MESH != 0 {
            return Err(format!("reserved stream mesh ID {id}"));
        }
        let spatial = self
            .spatial
            .as_mut()
            .ok_or("spatial renderer is not prepared")?;
        let limits = self.device.limits();
        if vertices.len() as u64 > limits.max_storage_buffer_binding_size
            || indices.len() as u64 > limits.max_buffer_size
        {
            return Err(format!("mesh {id} exceeds device limits"));
        }
        let index_count =
            validate_mesh(vertices, indices, layout).map_err(|e| format!("mesh {id}: {e}"))?;
        let binding = VertexBinding::new(vertices, layout);
        let joints = binding.joints(indices);
        let scope = self.device.push_error_scope(ErrorFilter::Validation);
        let vertex_buffer = self.device.create_buffer_init(&BufferInitDescriptor {
            label: Some("spatial vertices"),
            contents: vertices,
            usage: BufferUsages::STORAGE,
        });
        let vertices = spatial.layouts.mesh_group(&self.device, &vertex_buffer);
        let indices = self.device.create_buffer_init(&BufferInitDescriptor {
            label: Some("spatial indices"),
            contents: indices,
            usage: BufferUsages::INDEX,
        });
        if let Some(error) = pollster::block_on(scope.pop()) {
            return Err(format!("mesh {id}: {error}"));
        }
        self.resource_revision += 1;
        spatial.meshes.insert(
            id,
            Mesh {
                revision: self.resource_revision,
                layout,
                binding,
                joints,
                vertices,
                indices,
                range: 0..index_count,
                base_vertex: 0,
            },
        );
        Ok(())
    }

    pub fn upload_spatial_indices(
        &mut self,
        id: u32,
        source: u32,
        indices: &[u8],
    ) -> Result<(), String> {
        let spatial = self
            .spatial
            .as_mut()
            .ok_or("spatial renderer is not prepared")?;
        if id & STREAM_MESH != 0 || spatial.meshes.contains_key(&id) {
            return Err(format!("reserved or live spatial mesh ID {id}"));
        }
        let original = spatial
            .meshes
            .get(&source)
            .ok_or_else(|| format!("mesh {id}: unknown source mesh {source}"))?;
        if indices.len() as u64 > self.device.limits().max_buffer_size {
            return Err(format!("mesh {id} exceeds device limits"));
        }
        let index_count = validate_indices(original.binding.count, indices)
            .map_err(|e| format!("mesh {id} from {source}: {e}"))?;
        let joints = original.binding.joints(indices);
        let scope = self.device.push_error_scope(ErrorFilter::Validation);
        let indices = self.device.create_buffer_init(&BufferInitDescriptor {
            label: Some("spatial indices"),
            contents: indices,
            usage: BufferUsages::INDEX,
        });
        if let Some(error) = pollster::block_on(scope.pop()) {
            return Err(format!("mesh {id}: {error}"));
        }
        self.resource_revision += 1;
        spatial.meshes.insert(
            id,
            Mesh {
                revision: self.resource_revision,
                layout: original.layout,
                binding: original.binding.clone(),
                joints,
                vertices: original.vertices.clone(),
                indices,
                range: 0..index_count,
                base_vertex: 0,
            },
        );
        Ok(())
    }

    pub fn destroy_spatial_mesh(&mut self, id: u32) {
        if let Some(spatial) = &mut self.spatial {
            spatial.meshes.remove(&id);
        }
    }

    pub fn upload_spatial_probes(&mut self, id: u32, data: &[u8]) -> Result<(), String> {
        let spatial = self
            .spatial
            .as_mut()
            .ok_or("spatial renderer is not prepared")?;
        if spatial.probes.contains_key(&id) {
            return Err(format!("reserved or live spatial probe buffer {id}"));
        }
        // Eight volumes, at most 4096 samples of 111 vec4 rows each.
        let limit = self
            .device
            .limits()
            .max_storage_buffer_binding_size
            .min(8 * 4096 * 111 * 16);
        if data.is_empty() || !data.len().is_multiple_of(16) || data.len() as u64 > limit {
            return Err(format!(
                "spatial probe buffer {id}: expected complete vec4 rows up to {limit} bytes, got {}",
                data.len()
            ));
        }
        let scope = self.device.push_error_scope(ErrorFilter::Validation);
        let buffer = self.device.create_buffer_init(&BufferInitDescriptor {
            label: Some("spatial probe coefficients"),
            contents: data,
            usage: BufferUsages::STORAGE,
        });
        if let Some(error) = pollster::block_on(scope.pop()) {
            return Err(format!("spatial probe buffer {id}: {error}"));
        }
        spatial.probes.insert(id, buffer);
        Ok(())
    }

    pub fn destroy_spatial_probes(&mut self, id: u32) {
        if id != 0
            && let Some(spatial) = &mut self.spatial
        {
            // Submitted bindings retain their buffer through the last screenshot.
            spatial.probes.remove(&id);
        }
    }

    pub fn dispose_spatial(&mut self) {
        self.spatial = None;
    }
}

impl Spatial {
    fn new(host: &GpuState, shader: &ShaderModule) -> Self {
        let device = &host.device;
        let buffer = &host.globals_buf;
        let layouts = Layouts::new(device);
        let image_layout = device.create_pipeline_layout(&PipelineLayoutDescriptor {
            label: Some("spatial image preparation"),
            bind_group_layouts: &[None, None, Some(&host.tex_bgl)],
            immediate_size: 0,
        });
        let image_pipeline = pipeline(
            device,
            shader,
            &image_layout,
            "fullscreenVertex",
            "materialImageFragment",
            Some((TextureFormat::Rgba8Unorm, 0)),
            None,
        );
        let decal_layout = device.create_pipeline_layout(&PipelineLayoutDescriptor {
            label: Some("spatial decal page preparation"),
            bind_group_layouts: &[Some(&layouts.frame), None, Some(&host.tex_bgl)],
            immediate_size: 0,
        });
        let decal_pipeline = pipeline(
            device,
            shader,
            &decal_layout,
            "fullscreenVertex",
            "decalPageFragment",
            Some((TextureFormat::Rgba8UnormSrgb, 0)),
            None,
        );
        let sky = pipeline(
            device,
            shader,
            &layouts.fullscreen,
            "fullscreenVertex",
            "skyFragment",
            Some((COLOR, 0)),
            Some(depth_state(false, CompareFunction::GreaterEqual)),
        );
        let fallback_depth = texture(
            device,
            "empty depth",
            DEPTH,
            1,
            1,
            TextureUsages::RENDER_ATTACHMENT,
        );
        let outlines = outlines::Outlines::new(device, shader, &fallback_depth);
        let composite_layout = device.create_pipeline_layout(&PipelineLayoutDescriptor {
            label: Some("spatial composite"),
            bind_group_layouts: &[
                Some(&layouts.frame),
                Some(&layouts.composite),
                Some(&outlines.layout),
            ],
            immediate_size: 0,
        });
        let post = post::Post::new(host, shader, &composite_layout);
        let shadow_sampler = device.create_sampler(&SamplerDescriptor {
            label: Some("spatial shadow comparison"),
            compare: Some(CompareFunction::LessEqual),
            min_filter: FilterMode::Linear,
            mag_filter: FilterMode::Linear,
            ..Default::default()
        });
        let samplers = HashMap::from([(0, sampler(device, 0)), (1, sampler(device, 1))]);
        let fallback_array = fallback_depth
            .texture()
            .create_view(&TextureViewDescriptor {
                dimension: Some(TextureViewDimension::D2Array),
                ..Default::default()
            });
        let empty_probes = device.create_buffer_init(&BufferInitDescriptor {
            label: Some("empty spatial probes"),
            contents: &[0; 16],
            usage: BufferUsages::STORAGE,
        });
        Self {
            programs: HashMap::from([(0, program_pipelines(device, shader, &layouts, ALL_MODES))]),
            frame_group: layouts.frame_group(device, buffer),
            frame_buffer: buffer.clone(),
            frame_bytes: 0,
            stream_group: layouts.mesh_group(device, buffer),
            streams: HashMap::new(),
            layouts,
            outlines,
            sky,
            post,
            shadow_sampler,
            samplers,
            image_pipeline,
            decal_pipeline,
            decals: HashMap::new(),
            material_images: HashMap::new(),
            color_downsample: TextureBlitterBuilder::new(device, TextureFormat::Rgba8UnormSrgb)
                .sample_type(FilterMode::Linear)
                .build(),
            data_downsample: TextureBlitterBuilder::new(device, TextureFormat::Rgba8Unorm)
                .sample_type(FilterMode::Linear)
                .build(),
            fallback_depth,
            fallback_array,
            probes: HashMap::from([(0, empty_probes)]),
            meshes: HashMap::new(),
            materials: HashMap::new(),
            targets: HashMap::new(),
            scenes: HashMap::new(),
            shadows: HashMap::new(),
            casters: shadows::Casters::default(),
            views: HashMap::new(),
            draws: Vec::new(),
        }
    }

    /// Downsample decoded material pages once, in linear light for colors and
    /// directly for independent data channels. Model packages carry baked mips.
    pub(super) fn generate_mips(
        &self,
        device: &Device,
        queue: &Queue,
        texture: &Texture,
        data: bool,
    ) {
        let mut encoder = device.create_command_encoder(&CommandEncoderDescriptor {
            label: Some("spatial material mip levels"),
        });
        self.encode_mips(device, &mut encoder, texture, data);
        queue.submit([encoder.finish()]);
    }

    fn encode_mips(
        &self,
        device: &Device,
        encoder: &mut CommandEncoder,
        texture: &Texture,
        data: bool,
    ) {
        let (blit, format) = if data {
            (&self.data_downsample, TextureFormat::Rgba8Unorm)
        } else {
            (&self.color_downsample, TextureFormat::Rgba8UnormSrgb)
        };
        for layer in 0..texture.depth_or_array_layers() {
            let view = |level| {
                texture.create_view(&TextureViewDescriptor {
                    dimension: Some(TextureViewDimension::D2),
                    format: Some(format),
                    base_array_layer: layer,
                    array_layer_count: Some(1),
                    base_mip_level: level,
                    mip_level_count: Some(1),
                    ..Default::default()
                })
            };
            let mut source = view(0);
            for level in 1..texture.mip_level_count() {
                let target = view(level);
                blit.copy(device, encoder, &source, &target);
                source = target;
            }
        }
    }

    /// Managed programs sample ordinary image files bottom-up. The same page
    /// can still be drawn as an unmodified top-down sprite in this very frame.
    fn material_image(
        &mut self,
        device: &Device,
        queue: &Queue,
        id: u32,
        page: &TextureEntry,
        premultiplied: bool,
    ) -> TextureView {
        if let Some(view) = self.material_images.get(&id) {
            return view.clone();
        }
        let texture = device.create_texture(&TextureDescriptor {
            label: Some("spatial image"),
            size: page.texture.size(),
            mip_level_count: page.texture.mip_level_count(),
            sample_count: 1,
            dimension: TextureDimension::D2,
            format: TextureFormat::Rgba8Unorm,
            usage: TextureUsages::TEXTURE_BINDING | TextureUsages::RENDER_ATTACHMENT,
            view_formats: &[TextureFormat::Rgba8UnormSrgb],
            texture_binding_view_dimension: None,
        });
        let mut encoder = device.create_command_encoder(&CommandEncoderDescriptor {
            label: Some("prepare spatial image"),
        });
        {
            let base = texture.create_view(&TextureViewDescriptor {
                mip_level_count: Some(1),
                ..Default::default()
            });
            let mut pass = encoder.begin_render_pass(&RenderPassDescriptor {
                label: Some("convert decoded page to straight bottom-up RGBA"),
                color_attachments: &[Some(color_attachment(
                    &base,
                    LoadOp::Clear(Color::TRANSPARENT),
                ))],
                ..Default::default()
            });
            pass.set_pipeline(&self.image_pipeline);
            pass.set_bind_group(2, &page.bind_group, &[]);
            let first = u32::from(premultiplied);
            pass.draw(0..3, first..first + 1);
        }
        self.encode_mips(device, &mut encoder, &texture, false);
        queue.submit([encoder.finish()]);
        let view = texture.create_view(&TextureViewDescriptor {
            format: Some(TextureFormat::Rgba8UnormSrgb),
            ..Default::default()
        });
        self.material_images.insert(id, view.clone());
        view
    }

    pub(super) fn forget_texture(&mut self, id: u32) {
        self.material_images.remove(&id);
        self.decals.retain(|_, pages| !pages.uses(id));
        self.views
            .retain(|_, view| view.key.decals == 0 || self.decals.contains_key(&view.key.decals));
        self.materials.retain(|key, _| !key.textures.contains(&id));
        self.scenes
            .retain(|key, _| key.sky != id && key.environment != id && key.baked_shadow != id);
        self.shadows.retain(|layout, _| layout.destination != id);
        self.views
            .retain(|_, view| view.destination != id && !view.post.samples(id));
        self.retire_attachments();
    }

    // Only the current submission is replayable. Held cameras keep their
    // cached depth, but need no private HDR targets or old probe bindings.
    fn retire_attachments(&mut self) {
        self.outlines.retain(&self.views);
        self.post.retain(&self.views);
        self.decals
            .retain(|id, _| self.views.values().any(|view| view.key.decals == *id));
        self.targets
            .retain(|key, _| self.views.values().any(|view| view.key.target == *key));
        self.scenes
            .retain(|key, _| self.views.values().any(|view| view.key == *key));
    }

    // A failed command stream may already have allocated several views. They
    // cannot be replayed, and repeated invalid frames must not pin their depth.
    pub(super) fn discard_frame(&mut self) {
        self.views.clear();
        self.shadows.retain(|_, depth| depth.is_submitted());
        self.retire_attachments();
        self.streams.clear();
        self.draws.clear();
    }

    fn material(
        &mut self,
        device: &Device,
        queue: &Queue,
        textures: &HashMap<u32, TextureEntry>,
        key: MaterialKey,
    ) -> Result<(), String> {
        if self.materials.contains_key(&key) {
            return Ok(());
        }
        let mut views = Vec::with_capacity(7);
        let mut sampler_keys = [0; 7];
        for (i, &id) in key.textures.iter().enumerate() {
            let color = matches!(i, 2 | 5) || (i == 0 && key.samplers & (1 << 20) == 0);
            let managed = match i {
                0 => key.samplers & (1 << 21) != 0,
                5 => key.samplers & (1 << 22) != 0,
                _ => false,
            };
            let page = textures
                .get(&id)
                .ok_or_else(|| format!("missing spatial texture {id}"))?;
            let view = match page.source {
                TextureSource::Image { premultiplied } if managed => {
                    self.material_image(device, queue, id, page, premultiplied)
                }
                _ => image_view(textures, id, color, i == 6)?,
            };
            views.push(view);
            let wrap = if i < 5 {
                (key.samplers >> (i * 4)) & 15
            } else {
                5
            };
            let sample = wrap | if page.linear { 0 } else { 16 };
            self.samplers
                .entry(sample)
                .or_insert_with(|| sampler(device, sample));
            sampler_keys[i] = sample;
        }
        let mut entries = Vec::with_capacity(14);
        for (i, view) in views.iter().enumerate() {
            let slot = 2 * i as u32;
            entries.push(image(slot, view));
            entries.push(sampling(slot + 1, &self.samplers[&sampler_keys[i]]));
        }
        let group = device.create_bind_group(&BindGroupDescriptor {
            label: Some("spatial material"),
            layout: &self.layouts.material,
            entries: &entries,
        });
        self.materials.insert(key, group);
        Ok(())
    }

    fn view_targets(&self, device: &Device, key: TargetKey, reads: u32, inspect: bool) -> Targets {
        let TargetKey {
            width,
            height,
            shadow,
        } = key;
        let shadow = if shadow > 0 {
            texture(
                device,
                "spatial shadow",
                DEPTH,
                shadow,
                shadow,
                TextureUsages::RENDER_ATTACHMENT,
            )
        } else {
            self.fallback_depth.clone()
        };
        let attachment = |label, format, bit| {
            texture(
                device,
                label,
                format,
                width,
                height,
                TextureUsages::RENDER_ATTACHMENT
                    | if reads & bit != 0 || (inspect && bit == READ_COLOR) {
                        TextureUsages::COPY_SRC
                    } else {
                        TextureUsages::empty()
                    },
            )
        };
        let color = attachment("spatial HDR", COLOR, READ_COLOR);
        let depth = attachment("spatial depth", DEPTH, READ_DEPTH);
        let silhouette = texture(
            device,
            "visible character mask",
            SILHOUETTE,
            width,
            height,
            TextureUsages::RENDER_ATTACHMENT
                | if inspect {
                    TextureUsages::COPY_SRC
                } else {
                    TextureUsages::empty()
                },
        );
        let opaque_color = (reads & READ_COLOR != 0).then(|| {
            texture(
                device,
                "opaque HDR",
                COLOR,
                width,
                height,
                TextureUsages::COPY_DST,
            )
        });
        let opaque_depth = (reads & READ_DEPTH != 0).then(|| {
            texture(
                device,
                "opaque depth",
                DEPTH,
                width,
                height,
                TextureUsages::COPY_DST,
            )
        });
        Targets {
            reads,
            color,
            depth,
            silhouette,
            shadow,
            opaque_color,
            opaque_depth,
        }
    }

    fn scene_bindings(
        &self,
        device: &Device,
        textures: &HashMap<u32, TextureEntry>,
        key: ViewKey,
        targets: &Targets,
        probes: &Buffer,
    ) -> Result<SceneBindings, String> {
        let baked_shadow = key.baked_shadow;
        if baked_shadow != 0 {
            let entry = textures
                .get(&baked_shadow)
                .ok_or_else(|| format!("missing Light3D.bakedShadow texture {baked_shadow}"))?;
            validate_baked_shadow(baked_shadow, entry.source, entry.texture.size())?;
        }
        // The reserved white texel supplies an unused array view when no field is active.
        let baked = image_view(textures, baked_shadow, false, true)?;
        let decals = self
            .decals
            .get(&key.decals)
            .map_or(&baked, |pages| &pages.view);
        let sky = image_view(textures, key.sky, true, false)?;
        let environment = image_view(textures, key.environment, true, false)?;
        let local = key.local.map(|layout| &self.shadows[&layout]);
        let point = local
            .and_then(|depth| depth.point.as_ref())
            .unwrap_or(&self.fallback_array);
        let spot = local
            .and_then(|depth| depth.spot.as_ref())
            .unwrap_or(&self.fallback_array);
        let group = |color, depth| {
            device.create_bind_group(&BindGroupDescriptor {
                label: Some("spatial scene"),
                layout: &self.layouts.scene,
                entries: &[
                    image(0, &sky),
                    image(1, &environment),
                    sampling(2, &self.samplers[&1]),
                    image(3, &targets.shadow),
                    sampling(4, &self.shadow_sampler),
                    image(5, color),
                    image(6, depth),
                    sampling(7, &self.samplers[&0]),
                    image(9, &baked),
                    image(10, point),
                    image(11, spot),
                    BindGroupEntry {
                        binding: 12,
                        resource: probes.as_entire_binding(),
                    },
                    image(13, decals),
                ],
            })
        };
        let lighting = group(&sky, &self.fallback_depth);
        let transparent = (targets.reads != 0).then(|| {
            group(
                targets.opaque_color.as_ref().unwrap_or(&sky),
                targets
                    .opaque_depth
                    .as_ref()
                    .unwrap_or(&self.fallback_depth),
            )
        });
        Ok(SceneBindings {
            probes: probes.clone(),
            lighting,
            transparent,
        })
    }

    pub(super) fn prepare_frame(
        &mut self,
        device: &Device,
        queue: &Queue,
        textures: &mut HashMap<u32, TextureEntry>,
        resource_revision: &mut u64,
        Frame {
            buffer,
            custom,
            cmds,
            data,
            filter,
        }: Frame<'_>,
    ) -> Result<(), String> {
        self.frame_bytes = data.len() as u64;
        if self.frame_buffer != *buffer {
            self.post.custom_group = custom.clone();
            self.frame_group = self.layouts.frame_group(device, buffer);
            self.stream_group = self.layouts.mesh_group(device, buffer);
            self.frame_buffer = buffer.clone();
        }
        trim_materials(&mut self.materials, &mut self.draws);
        self.draws.clear();
        self.views.clear();
        self.streams.clear();
        let max_edge = device.limits().max_texture_dimension_2d;
        let mut view = None;
        let mut destination = 0;
        for (index, cmd) in cmds.iter().enumerate() {
            match *cmd {
                DrawCmd::SetRenderTarget {
                    tex_id,
                    should_clear,
                    ..
                } if view.is_none() => {
                    destination = tex_id;
                    if should_clear
                        && tex_id != 0
                        && let Some(target) = textures.get_mut(&tex_id)
                    {
                        target.mark_written(resource_revision);
                    }
                }
                // A camera can sample a render target before a later pass in
                // this same frame overwrites it. Advance revisions in draw order.
                DrawCmd::DrawIndexed { .. } if view.is_none() && destination != 0 => {
                    if let Some(target) = textures.get_mut(&destination) {
                        target.mark_written(resource_revision);
                    }
                }
                DrawCmd::BeginSpatial {
                    byte_offset,
                    x,
                    y,
                    w,
                    h,
                } if view.is_none() => {
                    if destination != 0
                        && textures
                            .get(&destination)
                            .is_none_or(|entry| entry.source != TextureSource::RenderTarget)
                    {
                        return Err(format!(
                            "camera at {byte_offset}: missing render target {destination}"
                        ));
                    }
                    let words = block(data, byte_offset)?;
                    let shadow = f32::from_bits(words[63]) as u32;
                    if w == 0 || h == 0 || w.max(h).max(shadow) > max_edge {
                        return Err(format!("invalid spatial target {w}x{h}, shadow {shadow}"));
                    }
                    let lights = LightTable::read(data, words)?;
                    let (decals, prepare_decals) = if filter.includes(destination) {
                        self.decal_pages(device, textures, data, words, destination)?
                    } else {
                        (0, 0)
                    };
                    let key = ViewKey {
                        target: TargetKey {
                            width: w,
                            height: h,
                            shadow,
                        },
                        sky: words[35],
                        environment: words[39],
                        baked_shadow: lights.baked_texture,
                        local: None,
                        probes: 0,
                        decals,
                    };
                    self.casters.clear();
                    view = Some((
                        index,
                        PreparedView {
                            prepare_decals,
                            key,
                            destination,
                            byte_offset,
                            face_offset: 0,
                            force_full: false,
                            lights,
                            x,
                            y,
                            reads: 0,
                            draws: self.draws.len()..self.draws.len(),
                            selection: None,
                            post: post::Plan::read(data, words, key.target, destination, textures)
                                .map_err(|error| format!("camera at {byte_offset}: {error}"))?,
                        },
                    ));
                }
                DrawCmd::LocalShadows {
                    byte_offset,
                    faces,
                    point_faces,
                    point_size,
                    camera,
                    generation,
                    force_full,
                } => {
                    let (start, active) = view
                        .as_mut()
                        .ok_or("local shadows outside a spatial view")?;
                    if index != *start + 1 {
                        return Err(
                            "local shadows must immediately follow the spatial camera".into()
                        );
                    }
                    let layout = ShadowLayout {
                        destination,
                        camera,
                        generation,
                        faces,
                        point_faces,
                        point_size,
                    };
                    if self
                        .views
                        .values()
                        .any(|view| view.key.local == Some(layout))
                    {
                        return Err(format!(
                            "camera {camera}: repeated local shadow owner for target {destination}"
                        ));
                    }
                    layout.validate(data, byte_offset)?;
                    active.key.local = Some(layout);
                    active.face_offset = byte_offset;
                    active.force_full = force_full;
                }
                DrawCmd::SpatialProbes { id } => {
                    let (start, active) = view.as_mut().ok_or("probes outside a spatial view")?;
                    if index != *start + 1 + usize::from(active.key.local.is_some()) {
                        return Err(
                            "spatial probes must follow the spatial camera and local shadows"
                                .into(),
                        );
                    }
                    if !self.probes.contains_key(&id) {
                        return Err(format!(
                            "camera at {}: unknown probe buffer {id}",
                            active.byte_offset
                        ));
                    }
                    active.key.probes = id;
                }
                DrawCmd::DrawSpatial {
                    mesh,
                    first,
                    count,
                    material_offset,
                    flags,
                } => {
                    let (_, active) = view.as_mut().ok_or("mesh outside a spatial view")?;
                    if mesh & STREAM_MESH != 0 {
                        if let std::collections::hash_map::Entry::Vacant(slot) =
                            self.streams.entry(mesh)
                        {
                            let (base_vertex, range) = stream_ranges(data, mesh)?;
                            slot.insert(Mesh {
                                revision: 0,
                                layout: 0,
                                binding: VertexBinding::default(),
                                joints: Box::default(),
                                vertices: self.stream_group.clone(),
                                indices: buffer.clone(),
                                range,
                                base_vertex,
                            });
                        }
                    } else if !self.meshes.contains_key(&mesh) {
                        return Err(format!("unknown mesh {mesh}"));
                    }
                    if count == 0
                        || (first as u64 + count as u64) * 64 > data.len() as u64
                        || flags & BLEND > 6
                    {
                        return Err(format!(
                            "mesh {mesh}: invalid spatial instance range or blend"
                        ));
                    }
                    if flags & SHADOW_ONLY == 0 {
                        active.reads |= flags & READS;
                    }
                    let faces = active.key.local.map_or(0, |layout| layout.faces);
                    if (flags >> 8) >> faces != 0 {
                        return Err(format!(
                            "mesh {mesh}: shadow face mask exceeds {faces} faces"
                        ));
                    }
                    let words = block(data, material_offset)?;
                    let [first_mark, marks, _, foliage] = surface_inputs(data, words)?;
                    let origins = instance_origins(data, words, first, count)?;
                    if marks != 0 && filter.includes(destination) {
                        let pages = self
                            .decals
                            .get(&active.key.decals)
                            .ok_or("missing decal page table")?;
                        decals::validate_marks(data, first_mark, marks, pages.count())?;
                    }
                    let program = words[40];
                    let mode = (flags & BLEND) as usize;
                    if self
                        .programs
                        .get(&program)
                        .is_none_or(|set| set.color[mode].is_none())
                    {
                        return Err(format!(
                            "mesh {mesh}: unprepared program {program} mode {mode}"
                        ));
                    }
                    let material = MaterialKey {
                        textures: words[32..39].try_into().unwrap(),
                        samplers: words[39],
                    };
                    self.material(device, queue, textures, material)?;
                    let geometry = if mesh & STREAM_MESH != 0 {
                        &self.streams[&mesh]
                    } else {
                        &self.meshes[&mesh]
                    };
                    let draw = PreparedDraw {
                        mesh,
                        first_index: geometry.range.start,
                        index_count: geometry.range.end - geometry.range.start,
                        first,
                        count,
                        flags,
                        program,
                        shadow_program: shadows::depth_program(words),
                        material,
                    };
                    if flags >> 8 != 0 {
                        self.casters.add(
                            data,
                            active,
                            &draw,
                            shadows::DepthInputs {
                                material: words,
                                material_offset,
                                foliage,
                                origins,
                            },
                            geometry,
                            textures,
                        )?;
                    }
                    self.draws.push(draw);
                }
                DrawCmd::EndSpatial {
                    palette,
                    styles,
                    spans,
                    jump,
                } => {
                    let (start, mut prepared) =
                        view.take().ok_or("unexpected end of spatial view")?;
                    if !filter.includes(destination) {
                        self.draws.truncate(prepared.draws.start);
                        continue;
                    }
                    prepared.draws.end = self.draws.len();
                    let key = prepared.key;
                    if palette != 0 {
                        let selection = outlines::Selection::read(
                            data,
                            &self.draws[prepared.draws.clone()],
                            palette,
                            styles,
                            spans,
                            jump,
                        )
                        .map_err(|error| format!("camera at {}: {error}", prepared.byte_offset))?;
                        self.outlines.prepare(device, key.target, &selection);
                        prepared.selection = Some(selection);
                    }
                    let reads = prepared.reads;
                    if let Some(layout) = key.local {
                        let depth = self
                            .shadows
                            .entry(layout)
                            .or_insert_with(|| LocalShadows::new(device, layout));
                        depth.prepare(device, &prepared, data, &mut self.casters)?;
                    }
                    // Visibility of a refractive surface can change every frame. Grow the
                    // snapshots once per target and copy only what this view samples.
                    let existing = self.targets.get(&key.target);
                    if existing.is_none_or(|t| reads & !t.reads != 0) {
                        let needed = reads | existing.map_or(0, |t| t.reads);
                        let targets = self.view_targets(device, key.target, needed, false);
                        self.scenes.retain(|scene, _| scene.target != key.target);
                        self.post.forget_target(key.target);
                        self.targets.insert(key.target, targets);
                    }
                    if destination != 0 {
                        textures
                            .get_mut(&destination)
                            .unwrap()
                            .mark_written(resource_revision);
                    }
                    self.views.insert(start, prepared);
                }
                _ if view.is_some() => return Err("non-spatial command inside spatial view".into()),
                _ => {}
            }
        }
        if view.is_some() {
            return Err("unterminated spatial view".into());
        }
        for view in self.views.values() {
            let key = view.key;
            self.post.prepare(
                device,
                &self.layouts.composite,
                &self.samplers[&0],
                &view.post,
                &self.targets[&key.target],
                textures,
            )?;
            let probes = &self.probes[&key.probes];
            if self
                .scenes
                .get(&key)
                .is_none_or(|scene| scene.probes != *probes)
            {
                let scene =
                    self.scene_bindings(device, textures, key, &self.targets[&key.target], probes)?;
                self.scenes.insert(key, scene);
            }
        }
        Ok(())
    }

    pub(super) fn submitted(&mut self, held: HeldCameras<'_>) {
        self.retire_attachments();
        self.shadows.retain(|layout, depth| {
            if self
                .views
                .values()
                .any(|view| view.key.local == Some(*layout))
            {
                depth.submitted();
                return true;
            }
            layout.destination != 0 && held.contains(layout.camera, layout.generation)
        });
    }

    fn draw_geometry(
        &self,
        pass: &mut RenderPass,
        draws: &[PreparedDraw],
        phase: Phase,
    ) -> Result<(), String> {
        let mut bound_mesh = None;
        let mut bound_material = None;
        let mut bound_program = None;
        for draw in draws {
            if !phase.includes(draw.flags) {
                continue;
            }
            let PreparedDraw {
                mesh,
                first,
                count,
                flags,
                program,
                shadow_program,
                material: key,
                ..
            } = *draw;
            let program = match phase {
                Phase::Shadow | Phase::Local(..) => shadow_program,
                _ => program,
            };
            let mode = (flags & BLEND) as usize;
            if bound_program != Some((program, mode)) {
                let pipelines = &self.programs[&program];
                pass.set_pipeline(match phase {
                    Phase::Shadow => &pipelines.sun,
                    Phase::Local(..) => &pipelines.local,
                    Phase::Outline => pipelines.outline.as_ref().expect("validated outline draw"),
                    _ => pipelines.color[mode]
                        .as_ref()
                        .expect("validated spatial pipeline"),
                });
                bound_program = Some((program, mode));
            }
            if bound_material != Some(key) {
                let group = self
                    .materials
                    .get(&key)
                    .ok_or("spatial texture released before replay")?;
                pass.set_bind_group(2, group, &[]);
                bound_material = Some(key);
            }
            let meshes = if mesh & STREAM_MESH != 0 {
                &self.streams
            } else {
                &self.meshes
            };
            let geometry = meshes
                .get(&mesh)
                .ok_or_else(|| format!("mesh {mesh} released before replay"))?;
            if bound_mesh != Some(mesh) {
                pass.set_bind_group(3, &geometry.vertices, &[]);
                pass.set_index_buffer(geometry.indices.slice(..), IndexFormat::Uint32);
                bound_mesh = Some(mesh);
            }
            pass.draw_indexed(
                draw.first_index..draw.first_index + draw.index_count,
                geometry.base_vertex,
                first..first + count,
            );
        }
        Ok(())
    }

    pub(super) fn encode(
        &self,
        device: &Device,
        encoder: &mut CommandEncoder,
        target: &TextureView,
        load: LoadOp<Color>,
        command_start: usize,
        filter: PassFilter,
    ) -> Result<(), String> {
        let view = self
            .views
            .get(&command_start)
            .ok_or("missing spatial view")?;
        let key = view.key;
        if view.prepare_decals != 0 && filter != PassFilter::SurfaceOnly {
            self.encode_decals(device, encoder, key.decals, view.prepare_decals);
        }
        let draws = &self.draws[view.draws.clone()];
        let targets = self
            .targets
            .get(&key.target)
            .ok_or("spatial inputs released before replay")?;
        let scene = self
            .scenes
            .get(&key)
            .ok_or("spatial lighting released before replay")?;
        if let Some(layout) = key.local {
            self.shadows[&layout].encode(encoder, self, view, draws)?;
        }
        self.draw_sun(encoder, view, targets)?;
        self.draw_color(
            encoder,
            view,
            targets,
            scene,
            &self.frame_group,
            Output::Lit,
        )?;
        self.encode_post(encoder, view, target, load)
    }

    fn draw_sun(
        &self,
        encoder: &mut CommandEncoder,
        view: &PreparedView,
        targets: &Targets,
    ) -> Result<(), String> {
        if view.key.target.shadow > 0 {
            let mut pass = encoder.begin_render_pass(&RenderPassDescriptor {
                label: Some("spatial shadow"),
                color_attachments: &[],
                depth_stencil_attachment: Some(depth_attachment(
                    &targets.shadow,
                    LoadOp::Clear(1.0),
                )),
                ..Default::default()
            });
            pass.set_bind_group(0, &self.frame_group, &[view.byte_offset]);
            self.draw_geometry(&mut pass, &self.draws[view.draws.clone()], Phase::Shadow)?;
        }
        Ok(())
    }

    fn draw_color(
        &self,
        encoder: &mut CommandEncoder,
        view: &PreparedView,
        targets: &Targets,
        scene: &SceneBindings,
        frame: &BindGroup,
        output: Output,
    ) -> Result<(), String> {
        let draws = &self.draws[view.draws.clone()];
        let offset = view.byte_offset;
        let reads = view.reads;
        {
            let mut pass = encoder.begin_render_pass(&RenderPassDescriptor {
                label: Some("spatial color"),
                color_attachments: &[
                    Some(color_attachment(
                        &targets.color,
                        LoadOp::Clear(Color::TRANSPARENT),
                    )),
                    Some(color_attachment(
                        &targets.silhouette,
                        LoadOp::Clear(Color::TRANSPARENT),
                    )),
                ],
                depth_stencil_attachment: Some(depth_attachment(
                    &targets.depth,
                    LoadOp::Clear(0.0),
                )),
                ..Default::default()
            });
            pass.set_bind_group(0, frame, &[offset]);
            pass.set_bind_group(1, &scene.lighting, &[]);
            match output {
                Output::Lit => {
                    pass.set_pipeline(&self.sky);
                    pass.draw(0..3, 0..1);
                }
                Output::Surface { x, y } => pass.set_scissor_rect(x, y, 1, 1),
            }
            self.draw_geometry(
                &mut pass,
                draws,
                if reads == 0 && output == Output::Lit {
                    Phase::All
                } else {
                    Phase::Opaque
                },
            )?;
        }
        if reads != 0 && output == Output::Lit {
            let group = scene
                .transparent
                .as_ref()
                .expect("prepared snapshot bindings");
            for (bit, source, snapshot) in [
                (READ_COLOR, &targets.color, &targets.opaque_color),
                (READ_DEPTH, &targets.depth, &targets.opaque_depth),
            ] {
                if reads & bit != 0 {
                    let snapshot = snapshot.as_ref().expect("prepared snapshot");
                    encoder.copy_texture_to_texture(
                        source.texture().as_image_copy(),
                        snapshot.texture().as_image_copy(),
                        source.texture().size(),
                    );
                }
            }
            let mut pass = encoder.begin_render_pass(&RenderPassDescriptor {
                label: Some("spatial transparent"),
                color_attachments: &[
                    Some(color_attachment(&targets.color, LoadOp::Load)),
                    Some(color_attachment(&targets.silhouette, LoadOp::Load)),
                ],
                depth_stencil_attachment: Some(depth_attachment(&targets.depth, LoadOp::Load)),
                ..Default::default()
            });
            pass.set_bind_group(0, frame, &[offset]);
            pass.set_bind_group(1, group, &[]);
            self.draw_geometry(&mut pass, draws, Phase::Transparent)?;
        }
        Ok(())
    }
}

// Keep offsets and ownership, not a second copy of the submitted light data.
struct LightTable {
    start: u64,
    flags: u32,
    first_local: u32,
    sun: Option<u32>,
    baked: Option<u32>,
    baked_texture: u32,
}

impl LightTable {
    fn read(data: &[u8], view: &[u32; 64]) -> Result<Self, String> {
        if view[43] & (INSPECT_SURFACE | INSPECT_GEOMETRY) != 0 {
            return Err("camera sets the reserved surface inspection flag".into());
        }
        let start = view[42] as usize * 16;
        let count = view[43] & LIGHT_COUNT;
        let lights: &[[u32; 16]] = data
            .get(start..start + count as usize * 64)
            .and_then(|bytes| bytemuck::try_cast_slice(bytes).ok())
            .ok_or_else(|| format!("invalid spatial light range at {start} for {count} lights"))?;
        let mut table = Self {
            start: start as u64,
            flags: view[43],
            first_local: count,
            sun: (f32::from_bits(view[63]) > 0.0).then(|| f32::from_bits(view[62]) as u32),
            baked: None,
            baked_texture: 0,
        };
        for (i, light) in lights.iter().enumerate() {
            if f32::from_bits(light[7]) >= 3.0 {
                table.first_local = table.first_local.min(i as u32);
            }
            if light[15] != 0 {
                if table.baked.is_some() {
                    return Err("multiple Light3D.bakedShadow sources in one view".into());
                }
                table.baked = Some(i as u32);
                table.baked_texture = light[15];
            }
        }
        Ok(table)
    }
}

const BEND_SIZE: usize = 256;
const BEND_ROW_BYTES: usize = BEND_SIZE * 2;

// A material may span several draws with different shadow masks or meshes.
fn instance_origins<'a>(
    data: &'a [u8],
    material: &[u32; 64],
    first: u32,
    count: u32,
) -> Result<&'a [[u32; 4]], String> {
    if material[44] == 0 {
        return Ok(&[]);
    }
    let relative = first.checked_sub(material[45]).ok_or_else(|| {
        format!(
            "instance {first} precedes the first spatial origin {}",
            material[45]
        )
    })?;
    let start = (material[44] as usize + relative as usize) * 16;
    data.get(start..start + count as usize * 16)
        .and_then(|bytes| bytemuck::try_cast_slice(bytes).ok())
        .ok_or_else(|| format!("invalid spatial origins for {count} instances at {first}"))
}

fn surface_inputs(data: &[u8], material: &[u32; 64]) -> Result<[u32; 4], String> {
    let at = material[46] as usize * 16;
    if at == 0 {
        return Ok([0; 4]);
    }
    let inputs: [u32; 4] = data
        .get(at..at + 16)
        .and_then(|row| bytemuck::try_from_bytes(row).ok())
        .copied()
        .ok_or_else(|| format!("invalid spatial surface inputs at {at}"))?;
    let [first, count, weather, foliage] = inputs;
    let rows = data.len() / 16;
    if (first == 0) != (count == 0) || first as usize + count as usize > rows {
        return Err(format!(
            "invalid spatial decal range at row {first} for {count} marks"
        ));
    }
    // The weather grid has two header rows and 60 x 60 packed scalars.
    if weather != 0 && weather as usize + 902 > rows {
        return Err(format!("invalid spatial weather field at row {weather}"));
    }
    if foliage != 0 {
        // Motion, mask, wind and origin. The last two words select a contiguous
        // strip of the shared RG8 field, or both zero when no contact is active.
        let start = foliage as usize * 16;
        let profile: &[u32; 16] = data
            .get(start..start + 64)
            .and_then(|bytes| bytemuck::try_from_bytes(bytes).ok())
            .ok_or_else(|| format!("invalid spatial foliage at row {foliage}"))?;
        let bend = profile[14] as usize;
        let first_z = (profile[15] & 0xffff) as usize;
        let height = (profile[15] >> 16) as usize;
        if (bend == 0 && profile[15] != 0)
            || (bend != 0 && height == 0)
            || first_z + height > BEND_SIZE
            || bend * 16 + height * BEND_ROW_BYTES > data.len()
        {
            return Err(format!("invalid spatial bend field at row {bend}"));
        }
    }
    Ok(inputs)
}

fn block(data: &[u8], offset: u32) -> Result<&[u32; 64], String> {
    if !offset.is_multiple_of(256) {
        return Err(format!("unaligned spatial block at {offset}"));
    }
    let start = offset as usize;
    data.get(start..start + 256)
        .and_then(|bytes| bytemuck::try_from_bytes(bytes).ok())
        .ok_or_else(|| format!("invalid spatial block at {start} in {} bytes", data.len()))
}

#[derive(Clone, Copy, PartialEq)]
enum Output {
    Lit,
    Surface { x: u32, y: u32 },
}

#[derive(Clone, Copy, PartialEq)]
enum Phase {
    Shadow,
    Local(u32, shadows::Group),
    Outline,
    All,
    Opaque,
    Transparent,
}

impl Phase {
    fn includes(self, flags: u32) -> bool {
        let visible = flags & SHADOW_ONLY == 0;
        match self {
            Self::Shadow => flags & CAST != 0,
            Self::Local(mask, group) => {
                flags & mask != 0
                    && match group {
                        shadows::Group::All => true,
                        shadows::Group::Static => flags & shadows::STATIC != 0,
                        shadows::Group::Moving => flags & shadows::STATIC == 0,
                    }
            }
            Self::All => visible,
            Self::Opaque | Self::Outline => visible && flags & (BLEND | READS) == 0,
            Self::Transparent => visible && flags & (BLEND | READS) != 0,
        }
    }
}

fn color_attachment(view: &TextureView, load: LoadOp<Color>) -> RenderPassColorAttachment<'_> {
    RenderPassColorAttachment {
        view,
        depth_slice: None,
        resolve_target: None,
        ops: Operations {
            load,
            store: StoreOp::Store,
        },
    }
}

fn depth_attachment(view: &TextureView, load: LoadOp<f32>) -> RenderPassDepthStencilAttachment<'_> {
    RenderPassDepthStencilAttachment {
        view,
        depth_ops: Some(Operations {
            load,
            store: StoreOp::Store,
        }),
        stencil_ops: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn instance_origins_follow_each_draw_in_a_shared_material() {
        let mut material = [0u32; 64];
        let data = [
            [0u32; 4],
            [0, 0, 0, 0.25f32.to_bits()],
            [0, 0, 0, (-0.75f32).to_bits()],
        ];
        let bytes = bytemuck::cast_slice(&data);
        assert!(
            instance_origins(bytes, &material, 20, 2)
                .unwrap()
                .is_empty()
        );
        material[44] = 1;
        material[45] = 20;
        assert_eq!(
            instance_origins(bytes, &material, 21, 1).unwrap(),
            &data[2..]
        );
        assert!(instance_origins(bytes, &material, 19, 1).is_err());
        assert!(instance_origins(bytes, &material, 21, 2).is_err());
        material[44] = u32::MAX;
        assert!(instance_origins(bytes, &material, 21, 1).is_err());
    }

    #[test]
    fn surface_extensions_require_complete_frame_ranges() {
        let mut data = [0u32; 925 * 4];
        let read = |words: &[u32]| {
            surface_inputs(bytemuck::cast_slice(words), words[..64].try_into().unwrap())
        };
        assert_eq!(read(&data), Ok([0; 4]));
        data[46] = 16;
        data[64..68].copy_from_slice(&[17, 2, 19, 921]);
        assert_eq!(read(&data), Ok([17, 2, 19, 921]));
        assert!(read(&data[..921 * 4 - 1]).unwrap_err().contains("weather"));
        data[66] = 0;
        assert!(
            read(&data[..data.len() - 1])
                .unwrap_err()
                .contains("foliage")
        );
        data[924 * 4 + 2] = 925;
        assert!(read(&data).unwrap_err().contains("bend"));
        data[924 * 4 + 3] = 256 << 16;
        let mut field = data.to_vec();
        field.resize(data.len() + 256 * 256 / 2, 0x80808080);
        assert_eq!(read(&field), Ok([17, 2, 0, 921]));
        assert!(
            read(&field[..field.len() - 1])
                .unwrap_err()
                .contains("bend")
        );
        data[67] = 0;
        data[65] = u32::MAX;
        assert!(read(&data).is_err());
        data[46] = u32::MAX;
        assert!(read(&data).is_err());
    }

    #[test]
    fn cropped_bend_fields_must_fit_both_the_image_and_the_upload() {
        // One input row, four foliage rows and two RG8 scanlines after the material.
        let mut data = vec![0u32; 21 * 4 + 2 * 128];
        data[46] = 16;
        data[16 * 4 + 3] = 17;
        let mut check = |offset: u32, first: u32, count: u32| {
            data[20 * 4 + 2] = offset;
            data[20 * 4 + 3] = first | (count << 16);
            surface_inputs(bytemuck::cast_slice(&data), data[..64].try_into().unwrap()).is_ok()
        };
        assert!(check(0, 0, 0));
        assert!(check(21, 0, 2));
        assert!(check(21, 254, 2));
        assert!(check(21, 255, 1));
        assert!(!check(21, 255, 2));
        assert!(!check(21, 256, 1));
        assert!(!check(21, 0, 0));
        assert!(!check(0, 0, 2));
        assert!(!check(0, 1, 0));
        assert!(!check(22, 254, 2));
        assert!(!check(u32::MAX, 0, 1));
    }

    #[test]
    fn baked_shadow_selection_uses_only_the_views_own_light_rows() {
        let mut data = [0u32; 64 + 2 * 16 + 8];
        data[42] = 16;
        data[43] = 0xe000_0002; // Lighting metadata, grading and silhouette, two lights.
        data[95] = 7;
        let read = |words: &[u32]| {
            LightTable::read(bytemuck::cast_slice(words), words[..64].try_into().unwrap())
                .map(|lights| lights.baked_texture)
        };
        assert_eq!(read(&data), Ok(7));
        assert!(read(&data[..95]).is_err());
        data[79] = 8;
        assert!(read(&data).is_err());
        data[43] = 1;
        assert_eq!(read(&data), Ok(8));
        data[43] = 0;
        assert_eq!(read(&data), Ok(0));
        for reserved in [0x1000_0000, 0x0800_0000, 0x1800_0000] {
            data[43] = reserved;
            assert!(read(&data).unwrap_err().contains("reserved"));
        }
    }

    #[test]
    fn inspecting_one_light_preserves_other_live_and_baked_sunlight() {
        let mut frame = [0u32; 64 + 16 * 5];
        frame[42] = 16;
        frame[43] = 5;
        frame[62] = 1f32.to_bits();
        frame[63] = 1024f32.to_bits();
        for (i, kind) in [1f32, 2.0, 2.0, 4.0, 3.0].iter().enumerate() {
            frame[64 + i * 16 + 7] = kind.to_bits();
        }
        frame[64 + 2 * 16 + 15] = 6;
        let lights = LightTable::read(
            bytemuck::cast_slice(&frame),
            frame[..64].try_into().unwrap(),
        )
        .unwrap();
        assert_eq!(lights.sun, Some(1));
        assert_eq!(lights.baked, Some(2));
        assert_eq!(lights.first_local, 3);
    }

    #[test]
    fn baked_shadow_pages_need_a_linear_array_of_complete_tiles() {
        let validate = |source, width, height, layers| {
            validate_baked_shadow(
                7,
                source,
                Extent3d {
                    width,
                    height,
                    depth_or_array_layers: layers,
                },
            )
        };
        let pages = TextureSource::Layers;
        assert!(validate(pages, 32, 32, 2).is_ok());
        assert!(validate(pages, 2048, 2048, 256).is_ok());
        assert!(validate(TextureSource::Pixels, 32, 32, 1).is_err());
        assert!(validate(pages, 32, 64, 2).is_err());
        assert!(validate(pages, 48, 48, 2).is_err());
        assert!(validate(pages, 4096, 4096, 2).is_err());
        assert!(validate(pages, 32, 32, 257).is_err());
    }

    #[test]
    fn churn_releases_cold_groups_but_keeps_each_sampler_needed_for_replay() {
        use std::rc::Rc;

        let key = |texture, samplers| MaterialKey {
            textures: [texture, 0, 0, 0, 0, 0, 0],
            samplers,
        };
        let mut groups = HashMap::new();
        for id in 1..=1024 {
            groups.insert(key(id, 0), Rc::new(()));
        }
        groups.insert(key(1, 5), Rc::new(()));
        let stale = Rc::downgrade(&groups[&key(2, 0)]);
        let clamp = Rc::downgrade(&groups[&key(1, 0)]);
        let repeat = Rc::downgrade(&groups[&key(1, 5)]);
        let mut draws = [0, 5, 0]
            .into_iter()
            .map(|samplers| PreparedDraw {
                first_index: 0,
                mesh: 1,
                index_count: 3,
                first: 0,
                count: 1,
                flags: 0,
                program: 0,
                shadow_program: 0,
                material: key(1, samplers),
            })
            .collect();
        trim_materials(&mut groups, &mut draws);
        assert!(stale.upgrade().is_none());
        assert!(clamp.upgrade().is_some());
        assert!(repeat.upgrade().is_some());
    }

    #[test]
    fn checks_indices_against_the_requested_vertex_layout() {
        // Position, normal, UV, color, skin, three UV pairs and two terrain deltas.
        let vertices = [0u8; (36 + 16 + 24 + 24) * 3];
        let indices = [0u32, 1, 2];
        let triangles = bytemuck::cast_slice(&indices);
        assert_eq!(validate_mesh(&vertices, triangles, 7), Ok(3));
        assert_eq!(validate_mesh(&[0; 40 * 3], triangles, 8), Ok(3));
        assert_eq!(validate_mesh(&[0; 104 * 3], triangles, 15), Ok(3));
        assert_eq!(validate_mesh(&[0; 40 * 3], triangles, 16), Ok(3));
        assert_eq!(validate_mesh(&[0; 108 * 3], triangles, 31), Ok(3));
        assert!(validate_mesh(&[0; 36 * 3], triangles, 32).is_err());
        assert!(validate_mesh(&[0; 36 * 3], triangles, 16).is_err());
        assert!(validate_mesh(&vertices[..200], triangles, 7).is_err());
        assert!(validate_mesh(&vertices, &triangles[..8], 7).is_err());
    }

    #[test]
    fn shadow_palettes_only_require_weighted_joints_of_indexed_vertices() {
        let mut vertices = [[0u8; 52]; 4];
        for (i, vertex) in vertices.iter_mut().enumerate() {
            let joint = [7u16, 2, 7, 55][i];
            vertex[36..38].copy_from_slice(&joint.to_le_bytes());
            vertex[38..40].copy_from_slice(&u16::MAX.to_le_bytes());
            vertex[44..46].copy_from_slice(&u16::MAX.to_le_bytes());
        }
        let triangles = [2u32, 1, 0];
        let binding = VertexBinding::new(vertices.as_flattened(), 1);
        assert_eq!(&*binding.joints(bytemuck::cast_slice(&triangles)), &[2, 7]);
        let changed = [0u32, 3, 2];
        assert_eq!(&*binding.joints(bytemuck::cast_slice(&changed)), &[7, 55]);
        assert!(validate_indices(binding.count, bytemuck::cast_slice(&[0u32, 4, 1])).is_err());
        assert!(validate_indices(binding.count, bytemuck::cast_slice(&[1u32, 2])).is_err());
    }

    #[test]
    fn stream_indices_are_local_to_the_vertex_range_before_the_header() {
        let mut frame = [0u32; 4 * 9 + 2 + 3];
        let header = STREAM_MESH | 36;
        frame[36..].copy_from_slice(&[1, 3, 0, 2, 1]);
        let range = |words: &[u32]| stream_ranges(bytemuck::cast_slice(words), header);
        assert_eq!(range(&frame), Ok((1, 38..41)));
        assert!(range(&frame[..37]).is_err());
        assert!(range(&frame[..40]).is_err());
        frame[40] = 3;
        assert!(range(&frame).is_err());
        frame[36] = u32::MAX;
        assert!(range(&frame).is_err());
    }
}
