//! Resident spatial resources. A view consumes the same command and upload streams as 2D.
use super::{DrawCmd, GpuState, TextureEntry, TextureSource, clamp_scissor};
use std::{
    collections::{HashMap, HashSet},
    num::NonZeroU64,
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

struct Mesh {
    vertices: BindGroup,
    indices: Buffer,
    range: std::ops::Range<u32>,
    base_vertex: i32,
}

fn validate_mesh(vertices: &[u8], indices: &[u8], layout: u32) -> Result<u32, String> {
    let stride = 36 + (layout & 1) * 16 + ((layout >> 1) & 1) * 24 + ((layout >> 2) & 1) * 24;
    if layout > 7 || vertices.is_empty() || !vertices.len().is_multiple_of(stride as usize) {
        return Err(format!(
            "invalid vertex layout {layout} or byte length {}",
            vertices.len()
        ));
    }
    if indices.is_empty() || !indices.len().is_multiple_of(12) {
        return Err(format!(
            "expected indexed triangles, received {} bytes",
            indices.len()
        ));
    }
    let count = vertices.len() / stride as usize;
    for &bytes in indices.as_chunks::<4>().0 {
        let index = u32::from_le_bytes(bytes);
        if index as usize >= count {
            return Err(format!("index {index} exceeds {count} vertices"));
        }
    }
    u32::try_from(indices.len() / 4).map_err(|_| "too many indices".into())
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
                sampled(8, false, false),
                sampled(9, false, true),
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
    let targets = [
        color.map(|(format, mode)| ColorTargetState {
            format,
            blend: blend(mode),
            write_mask: ColorWrites::ALL,
        }),
        color
            .filter(|(format, _)| *format == COLOR)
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
            module: shader,
            entry_point: Some(vertex),
            buffers: &[],
            compilation_options: Default::default(),
        },
        fragment: Some(FragmentState {
            module: shader,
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

type Pipelines = [Option<RenderPipeline>; 7];
const ALL_MODES: u32 = (1 << 7) - 1;

fn program_pipelines(
    device: &Device,
    shader: &ShaderModule,
    layouts: &Layouts,
    modes: u32,
) -> Pipelines {
    std::array::from_fn(|mode| {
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
    })
}

#[derive(Clone, Copy, Hash, PartialEq, Eq)]
struct MaterialKey {
    textures: [u32; 7],
    samplers: u32,
}

#[derive(Clone, Copy, Hash, PartialEq, Eq)]
struct ViewKey {
    width: u32,
    height: u32,
    sky: u32,
    environment: u32,
    shadow: u32,
    baked_shadow: u32,
}

// Store one resolved record per draw. The frame buffer can also contain large
// palettes and vertex streams, so its byte offsets make poor table indices.
struct PreparedDraw {
    mesh: u32,
    first: u32,
    count: u32,
    flags: u32,
    program: u32,
    material: MaterialKey,
}

struct PreparedView {
    key: ViewKey,
    byte_offset: u32,
    x: u32,
    y: u32,
    reads: u32,
    draws: std::ops::Range<usize>,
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
    lighting: BindGroup,
    transparent: Option<BindGroup>,
    composite: BindGroup,
}

pub(super) struct Spatial {
    layouts: Layouts,
    programs: HashMap<u32, Pipelines>,
    sky: RenderPipeline,
    composite: RenderPipeline,
    shadow: RenderPipeline,
    meshes: HashMap<u32, Mesh>,
    streams: HashMap<u32, Mesh>,
    stream_group: BindGroup,
    materials: HashMap<MaterialKey, BindGroup>,
    samplers: HashMap<u32, Sampler>,
    shadow_sampler: Sampler,
    image_pipeline: RenderPipeline,
    material_images: HashMap<u32, TextureView>,
    color_downsample: TextureBlitter,
    data_downsample: TextureBlitter,
    fallback_depth: TextureView,
    frame_buffer: Buffer,
    frame_group: BindGroup,
    draws: Vec<PreparedDraw>,
    views: HashMap<usize, PreparedView>,
    targets: HashMap<ViewKey, Targets>,
    // Offscreen cameras may skip submissions between refreshes. Keep one
    // layout per destination and share its scratch images across equal views.
    offscreen: HashMap<u32, ViewKey>,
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
        spatial.meshes.insert(
            id,
            Mesh {
                vertices,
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

    pub fn dispose_spatial(&mut self) {
        self.spatial = None;
    }
}

impl Spatial {
    fn new(host: &GpuState, shader: &ShaderModule) -> Self {
        let device = &host.device;
        let buffer = &host.globals_buf;
        let format = host.config.format;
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
        let sky = pipeline(
            device,
            shader,
            &layouts.fullscreen,
            "fullscreenVertex",
            "skyFragment",
            Some((COLOR, 0)),
            Some(depth_state(false, CompareFunction::GreaterEqual)),
        );
        let composite = pipeline(
            device,
            shader,
            &layouts.fullscreen,
            "fullscreenVertex",
            "compositeFragment",
            Some((format, 1)),
            None,
        );
        let shadow = pipeline(
            device,
            shader,
            &layouts.shadow,
            "shadowVertex",
            "shadowFragment",
            None,
            Some(depth_state(true, CompareFunction::LessEqual)),
        );
        let shadow_sampler = device.create_sampler(&SamplerDescriptor {
            label: Some("spatial shadow comparison"),
            compare: Some(CompareFunction::LessEqual),
            min_filter: FilterMode::Linear,
            mag_filter: FilterMode::Linear,
            ..Default::default()
        });
        let samplers = HashMap::from([(0, sampler(device, 0)), (1, sampler(device, 1))]);
        Self {
            programs: HashMap::from([(0, program_pipelines(device, shader, &layouts, ALL_MODES))]),
            frame_group: layouts.frame_group(device, buffer),
            frame_buffer: buffer.clone(),
            stream_group: layouts.mesh_group(device, buffer),
            streams: HashMap::new(),
            layouts,
            sky,
            composite,
            shadow,
            shadow_sampler,
            samplers,
            image_pipeline,
            material_images: HashMap::new(),
            color_downsample: TextureBlitterBuilder::new(device, TextureFormat::Rgba8UnormSrgb)
                .sample_type(FilterMode::Linear)
                .build(),
            data_downsample: TextureBlitterBuilder::new(device, TextureFormat::Rgba8Unorm)
                .sample_type(FilterMode::Linear)
                .build(),
            fallback_depth: texture(
                device,
                "empty depth",
                DEPTH,
                1,
                1,
                TextureUsages::RENDER_ATTACHMENT,
            ),
            meshes: HashMap::new(),
            materials: HashMap::new(),
            targets: HashMap::new(),
            offscreen: HashMap::new(),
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
        self.materials.retain(|key, _| !key.textures.contains(&id));
        self.targets
            .retain(|key, _| key.sky != id && key.environment != id && key.baked_shadow != id);
        self.offscreen
            .retain(|output, key| *output != id && self.targets.contains_key(key));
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

    fn view_targets(
        &self,
        device: &Device,
        textures: &HashMap<u32, TextureEntry>,
        key: ViewKey,
        reads: u32,
    ) -> Result<Targets, String> {
        let ViewKey {
            width,
            height,
            sky,
            environment,
            shadow,
            baked_shadow,
        } = key;
        if baked_shadow != 0 {
            let entry = textures
                .get(&baked_shadow)
                .ok_or_else(|| format!("missing Light3D.bakedShadow texture {baked_shadow}"))?;
            validate_baked_shadow(baked_shadow, entry.source, entry.texture.size())?;
        }
        // The reserved white texel supplies an unused array view when no field is active.
        let baked = image_view(textures, baked_shadow, false, true)?;
        let sky = image_view(textures, sky, true, false)?;
        let environment = image_view(textures, environment, true, false)?;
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
                    | if reads & bit != 0 {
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
            TextureUsages::RENDER_ATTACHMENT,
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
        let group = |color, depth, mask| {
            device.create_bind_group(&BindGroupDescriptor {
                label: Some("spatial scene"),
                layout: &self.layouts.scene,
                entries: &[
                    image(0, &sky),
                    image(1, &environment),
                    sampling(2, &self.samplers[&1]),
                    image(3, &shadow),
                    sampling(4, &self.shadow_sampler),
                    image(5, color),
                    image(6, depth),
                    sampling(7, &self.samplers[&0]),
                    image(8, mask),
                    image(9, &baked),
                ],
            })
        };
        let lighting = group(&sky, &self.fallback_depth, &sky);
        let transparent = (reads != 0).then(|| {
            group(
                opaque_color.as_ref().unwrap_or(&sky),
                opaque_depth.as_ref().unwrap_or(&self.fallback_depth),
                &sky,
            )
        });
        let composite = group(&color, &depth, &silhouette);
        Ok(Targets {
            reads,
            color,
            depth,
            silhouette,
            shadow,
            opaque_color,
            opaque_depth,
            lighting,
            transparent,
            composite,
        })
    }

    pub(super) fn prepare_frame(
        &mut self,
        device: &Device,
        queue: &Queue,
        buffer: &Buffer,
        textures: &HashMap<u32, TextureEntry>,
        cmds: &[DrawCmd],
        data: &[u8],
    ) -> Result<(), String> {
        if self.frame_buffer != *buffer {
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
                    if should_clear && tex_id != 0 {
                        self.offscreen.remove(&tex_id);
                    }
                }
                DrawCmd::BeginSpatial {
                    byte_offset,
                    x,
                    y,
                    w,
                    h,
                } if view.is_none() => {
                    let words = block(data, byte_offset)?;
                    let shadow = f32::from_bits(words[63]) as u32;
                    if w == 0 || h == 0 || w.max(h).max(shadow) > max_edge {
                        return Err(format!("invalid spatial target {w}x{h}, shadow {shadow}"));
                    }
                    let key = ViewKey {
                        width: w,
                        height: h,
                        sky: words[35],
                        environment: words[39],
                        shadow,
                        baked_shadow: baked_shadow_id(data, words)?,
                    };
                    view = Some((
                        index,
                        PreparedView {
                            key,
                            byte_offset,
                            x,
                            y,
                            reads: 0,
                            draws: self.draws.len()..self.draws.len(),
                        },
                    ));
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
                    active.reads |= flags & READS;
                    let words = block(data, material_offset)?;
                    let program = words[40];
                    let mode = (flags & BLEND) as usize;
                    if self
                        .programs
                        .get(&program)
                        .is_none_or(|set| set[mode].is_none())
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
                    self.draws.push(PreparedDraw {
                        mesh,
                        first,
                        count,
                        flags,
                        program,
                        material,
                    });
                }
                DrawCmd::EndSpatial => {
                    let (start, mut prepared) =
                        view.take().ok_or("unexpected end of spatial view")?;
                    prepared.draws.end = self.draws.len();
                    let key = prepared.key;
                    let reads = prepared.reads;
                    // Visibility of a refractive surface can change every frame. Grow the
                    // snapshots once per target and copy only what this view samples.
                    let existing = self.targets.get(&key);
                    if existing.is_none_or(|t| reads & !t.reads != 0) {
                        let needed = reads | existing.map_or(0, |t| t.reads);
                        let targets = self.view_targets(device, textures, key, needed)?;
                        self.targets.insert(key, targets);
                    }
                    if destination != 0 && textures.contains_key(&destination) {
                        self.offscreen.insert(destination, key);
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
        self.targets.retain(|key, _| {
            self.views.values().any(|view| view.key == *key)
                || self.offscreen.values().any(|layout| layout == key)
        });
        Ok(())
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
        if phase == Phase::Shadow {
            pass.set_pipeline(&self.shadow);
        }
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
                material: key,
            } = *draw;
            let mode = (flags & BLEND) as usize;
            if phase != Phase::Shadow && bound_program != Some((program, mode)) {
                pass.set_pipeline(
                    self.programs[&program][mode]
                        .as_ref()
                        .expect("validated spatial pipeline"),
                );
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
                geometry.range.clone(),
                geometry.base_vertex,
                first..first + count,
            );
        }
        Ok(())
    }

    pub(super) fn encode(
        &self,
        encoder: &mut CommandEncoder,
        target: &TextureView,
        load: LoadOp<Color>,
        size: (u32, u32),
        command_start: usize,
    ) -> Result<(), String> {
        let view = self
            .views
            .get(&command_start)
            .ok_or("missing spatial view")?;
        let key = view.key;
        let reads = view.reads;
        let offset = view.byte_offset;
        let draws = &self.draws[view.draws.clone()];
        let targets = self
            .targets
            .get(&key)
            .ok_or("spatial inputs released before replay")?;
        if key.shadow > 0 {
            let mut pass = encoder.begin_render_pass(&RenderPassDescriptor {
                label: Some("spatial shadow"),
                color_attachments: &[],
                depth_stencil_attachment: Some(depth_attachment(
                    &targets.shadow,
                    LoadOp::Clear(1.0),
                )),
                ..Default::default()
            });
            pass.set_bind_group(0, &self.frame_group, &[offset]);
            self.draw_geometry(&mut pass, draws, Phase::Shadow)?;
        }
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
            pass.set_bind_group(0, &self.frame_group, &[offset]);
            pass.set_bind_group(1, &targets.lighting, &[]);
            pass.set_pipeline(&self.sky);
            pass.draw(0..3, 0..1);
            self.draw_geometry(
                &mut pass,
                draws,
                if reads == 0 {
                    Phase::All
                } else {
                    Phase::Opaque
                },
            )?;
        }
        if reads != 0 {
            let group = targets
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
            pass.set_bind_group(0, &self.frame_group, &[offset]);
            pass.set_bind_group(1, group, &[]);
            self.draw_geometry(&mut pass, draws, Phase::Transparent)?;
        }
        let mut pass = encoder.begin_render_pass(&RenderPassDescriptor {
            label: Some("spatial composite"),
            color_attachments: &[Some(color_attachment(target, load))],
            ..Default::default()
        });
        if let Some((x, y, w, h)) =
            clamp_scissor(view.x, view.y, key.width, key.height, size.0, size.1)
        {
            pass.set_viewport(x as f32, y as f32, w as f32, h as f32, 0.0, 1.0);
            pass.set_scissor_rect(x, y, w, h);
            pass.set_pipeline(&self.composite);
            pass.set_bind_group(0, &self.frame_group, &[offset]);
            pass.set_bind_group(1, &targets.composite, &[]);
            pass.draw(0..3, 0..1);
        }
        Ok(())
    }
}

// Light offsets count vec4 rows. Each light has four rows; the last word
// is the resident array handle, zero for every light without a field.
fn baked_shadow_id(data: &[u8], view: &[u32; 64]) -> Result<u32, String> {
    let start = view[42] as usize * 16;
    let count = (view[43] & 0x3fff_ffff) as usize;
    let lights: &[[u32; 16]] = data
        .get(start..start + count * 64)
        .and_then(|bytes| bytemuck::try_cast_slice(bytes).ok())
        .ok_or_else(|| format!("invalid spatial light range at {start} for {count} lights"))?;
    let mut fields = lights.iter().map(|light| light[15]).filter(|id| *id != 0);
    let id = fields.next().unwrap_or(0);
    if fields.next().is_some() {
        return Err("multiple Light3D.bakedShadow sources in one view".into());
    }
    Ok(id)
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
enum Phase {
    Shadow,
    All,
    Opaque,
    Transparent,
}

impl Phase {
    fn includes(self, flags: u32) -> bool {
        let visible = flags & SHADOW_ONLY == 0;
        match self {
            Self::Shadow => flags & CAST != 0,
            Self::All => visible,
            Self::Opaque => visible && flags & (BLEND | READS) == 0,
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
    fn baked_shadow_selection_uses_only_the_views_own_light_rows() {
        let mut data = [0u32; 64 + 2 * 16 + 8];
        data[42] = 16;
        data[43] = 0xc000_0002; // Grading and silhouette flags, two lights.
        data[95] = 7;
        let read = |words: &[u32]| {
            baked_shadow_id(bytemuck::cast_slice(words), words[..64].try_into().unwrap())
        };
        assert_eq!(read(&data), Ok(7));
        assert!(read(&data[..95]).is_err());
        data[79] = 8;
        assert!(read(&data).is_err());
        data[43] = 1;
        assert_eq!(read(&data), Ok(8));
        data[43] = 0;
        assert_eq!(read(&data), Ok(0));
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
                mesh: 1,
                first: 0,
                count: 1,
                flags: 0,
                program: 0,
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
        assert!(validate_mesh(&vertices, triangles, 8).is_err());
        assert!(validate_mesh(&vertices[..200], triangles, 7).is_err());
        assert!(validate_mesh(&vertices, &triangles[..8], 7).is_err());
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
