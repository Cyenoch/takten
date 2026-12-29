//! Per-camera post passes. Cached chains own their bindings, while sequential
//! cameras reuse transient images of the same size. Only the last pass blends
//! into the destination. Every earlier color pass keeps linear HDR precision.
use super::super::CUSTOM_UBO_BYTES;
use super::{
    COLOR, GpuState, LIGHT_COUNT, PreparedView, Spatial, TargetKey, Targets, TextureEntry, block,
    clamp_scissor, color_attachment, image, pipeline, pipeline_stages, sampled, sampler_layout,
    sampling,
};
use std::collections::HashMap;
use wgpu::util::{DeviceExt, TextureDataOrder};
use wgpu::*;

// Keep in sync with postPrograms in spatialPost.wgsl.ts.
const COMPOSITE: u32 = 0;
const DOF: u32 = 1;
const PREFILTER: u32 = 2;
const DOWN: u32 = 3;
const UP: u32 = 4;
const FXAA: u32 = 5;
const EDGES: u32 = 6;
const WEIGHTS: u32 = 7;
const BLEND: u32 = 8;
const PIXELATE: u32 = 9;
const ABERRATION: u32 = 10;
const CRT: u32 = 11;
const DISPLAY: u32 = 12;
const SHADER: u32 = 13;
const FIRST_CUSTOM: u32 = 16;
const AREA_BYTES: usize = 160 * 80 * 2;
const TABLE_BYTES: usize = AREA_BYTES + 64 * 16;

#[derive(Clone, Copy, Hash, PartialEq, Eq, Default)]
struct Settings {
    levels: u32,
    divisor: u32,
    aa: u32,
    dof: bool,
    lut: u32,
    shader: u32,
    map: u32,
    readers: [u8; 4],
}

#[derive(Clone, Copy, Hash, PartialEq, Eq)]
struct Key {
    target: TargetKey,
    settings: Settings,
}

pub(super) struct Plan {
    key: Key,
    offset: u32,
    custom_offset: u32,
}

impl Plan {
    pub(super) fn samples(&self, id: u32) -> bool {
        let s = self.key.settings;
        id != 0 && (s.map == id || s.lut == id)
    }

    pub(super) fn read(
        data: &[u8],
        view: &[u32; 64],
        target: TargetKey,
        destination: u32,
        textures: &HashMap<u32, TextureEntry>,
    ) -> Result<Self, String> {
        let mut plan = Self {
            key: Key {
                target,
                settings: Settings::default(),
            },
            offset: 0,
            custom_offset: 0,
        };
        if view[43] & (1 << 30) == 0 {
            return Ok(plan);
        }
        let grade = view[42]
            .checked_add((view[43] & LIGHT_COUNT) * 4)
            .ok_or("grade row overflow")?;
        let start = grade as usize * 16;
        let color: &[u32; 8] = data
            .get(start..start + 32)
            .and_then(|bytes| bytemuck::try_from_bytes(bytes).ok())
            .ok_or("truncated camera grade")?;
        if color[..7]
            .iter()
            .any(|bits| !f32::from_bits(*bits).is_finite())
        {
            return Err("non-finite camera grade".into());
        }
        if color[7] == 0 {
            return Ok(plan);
        }
        plan.offset = color[7].checked_mul(16).ok_or("post offset overflow")?;
        let words = block(data, plan.offset)?;
        let values: &[f32; 64] = bytemuck::cast_ref(words);
        if words[22] != grade
            || words[23] != color[7]
            || values[..22]
                .iter()
                .chain(&values[24..37])
                .any(|v| !v.is_finite())
        {
            return Err("invalid camera post parameters".into());
        }
        let [lut, levels, divisor, aa, shader, offset, map, dof] =
            words[40..48].try_into().unwrap();
        if levels > 6
            || (levels != 0 && !matches!(divisor, 2 | 4))
            || aa > 2
            || dof > 1
            || (levels > 0) != (values[27] > 0.0)
            || (lut != 0) != (values[34] >= 2.0)
        {
            return Err("invalid camera bloom, LUT, AA or lens selection".into());
        }
        if levels > 1 {
            let last = divisor << (levels - 1);
            if (target.width.min(target.height) + last / 2) / last < 4 {
                return Err("Bloom level exceeds the camera resolution".into());
            }
        }
        let input = |id| {
            textures
                .get(&id)
                .filter(|entry| {
                    (id == 0 || id != destination) && entry.texture.depth_or_array_layers() == 1
                })
                .ok_or_else(|| format!("missing or aliased camera input texture {id}"))
        };
        if lut != 0 {
            let texture = input(lut)?;
            let [x, y, n] = [values[32], values[33], values[34]];
            if [x, y, n].iter().any(|v| *v < 0.0 || v.fract() != 0.0)
                || x + n * n > texture.width as f32
                || y + n > texture.height as f32
            {
                return Err(format!("invalid ColorAdjust.lut strip in texture {lut}"));
            }
        }
        let count = words[53] as usize;
        if count > 4 || words[48] > 15 {
            return Err("invalid camera display stages".into());
        }
        let mut readers = [0u8; 4];
        let mut seen = 0u32;
        for (index, &stage) in words[48..=48 + count].iter().enumerate() {
            if (stage & 8 != 0) != (index == count) {
                return Err("invalid camera display transfer".into());
            }
            if index == 0 {
                continue;
            }
            let id = stage >> 4;
            if !matches!(id, PIXELATE | ABERRATION | CRT | SHADER) || seen & (1 << id) != 0 {
                return Err(format!("invalid camera display reader {id}"));
            }
            seen |= 1 << id;
            readers[index - 1] = stage as u8;
        }
        if seen & (1 << SHADER) != 0 {
            if shader < FIRST_CUSTOM
                || !offset.is_multiple_of(256)
                || u64::from(offset) + CUSTOM_UBO_BYTES > data.len() as u64
            {
                return Err("invalid camera PostShader uniforms".into());
            }
            input(map)?;
            plan.custom_offset = offset;
        } else if shader != 0 || map != 0 || offset != 0 {
            return Err("orphaned camera PostShader inputs".into());
        }
        plan.key.settings = Settings {
            levels,
            divisor,
            aa,
            dof: dof != 0,
            lut,
            shader,
            map,
            readers,
        };
        Ok(plan)
    }
}

#[derive(Clone, Copy, Hash, PartialEq, Eq)]
enum Slot {
    Front,
    Back,
    Bloom,
    Edges,
    Weights,
}

#[derive(Clone, Copy, Hash, PartialEq, Eq)]
struct Scratch {
    width: u32,
    height: u32,
    slot: Slot,
}

impl Scratch {
    fn format(self) -> TextureFormat {
        match self.slot {
            Slot::Edges => TextureFormat::Rg8Unorm,
            Slot::Weights => TextureFormat::Rgba8Unorm,
            _ => COLOR,
        }
    }
}

// None selects the original scene as input or the camera destination as output.
struct Step {
    id: u32,
    flags: u32,
    source: Option<Scratch>,
    extra: Option<Scratch>,
    output: Option<Scratch>,
}

impl Key {
    fn steps(self) -> Vec<Step> {
        let TargetKey { width, height, .. } = self.target;
        let s = self.settings;
        let image = |slot| Scratch {
            width,
            height,
            slot,
        };
        let mut steps = Vec::new();
        let mut color = None;
        if s.dof {
            color = Some(image(Slot::Front));
            steps.push(Step {
                id: DOF,
                flags: 0,
                source: None,
                extra: None,
                output: color,
            });
        }
        let level = |i: u32| {
            let divisor = s.divisor << i;
            let round = |size: u32| ((size + divisor / 2) / divisor).max(1);
            Scratch {
                width: round(width),
                height: round(height),
                slot: Slot::Bloom,
            }
        };
        let mut glow = None;
        for i in 0..s.levels {
            let output = Some(level(i));
            steps.push(Step {
                id: if i == 0 { PREFILTER } else { DOWN },
                flags: 0,
                source: glow.or(color),
                extra: None,
                output,
            });
            glow = output;
        }
        for i in (1..s.levels).rev() {
            let output = Some(level(i - 1));
            steps.push(Step {
                id: UP,
                flags: 0,
                source: glow,
                extra: None,
                output,
            });
            glow = output;
        }
        let mut display = |id, flags, extra| {
            let next = if color == Some(image(Slot::Front)) {
                Slot::Back
            } else {
                Slot::Front
            };
            let output = Some(image(next));
            steps.push(Step {
                id,
                flags,
                source: color,
                extra,
                output,
            });
            color = output;
        };
        display(COMPOSITE, 0, glow);
        for stage in s.readers.into_iter().take_while(|stage| *stage != 0) {
            let id = u32::from(stage >> 4);
            let flags = u32::from(stage & 15);
            if id == SHADER {
                display(s.shader, 0, None);
                if flags & (1 | 2 | 8) != 0 {
                    display(DISPLAY, flags, None);
                }
            } else {
                display(id, flags, None);
            }
        }
        match s.aa {
            1 => steps.push(Step {
                id: FXAA,
                flags: 0,
                source: color,
                extra: None,
                output: None,
            }),
            2 => {
                let edges = Some(image(Slot::Edges));
                let weights = Some(image(Slot::Weights));
                steps.push(Step {
                    id: EDGES,
                    flags: 0,
                    source: color,
                    extra: None,
                    output: edges,
                });
                steps.push(Step {
                    id: WEIGHTS,
                    flags: 0,
                    source: edges,
                    extra: None,
                    output: weights,
                });
                steps.push(Step {
                    id: BLEND,
                    flags: 0,
                    source: color,
                    extra: weights,
                    output: None,
                });
            }
            _ => steps.last_mut().unwrap().output = None,
        }
        steps
    }
}

// Bindings and pipelines are immutable after creation. Changing a lens,
// exposure, outline palette or uniform slot never invalidates a cached chain.
struct Pass {
    id: u32,
    flags: u32,
    source: BindGroup,
    output: Option<Scratch>,
}

struct Chain {
    passes: Vec<Pass>,
    map: Option<BindGroup>,
}

pub(super) struct Post {
    pipelines: HashMap<(u32, bool), RenderPipeline>,
    chains: HashMap<Key, Chain>,
    targets: HashMap<Scratch, TextureView>,
    tables: Option<BindGroup>,
    custom_layout: BindGroupLayout,
    pub(super) custom_group: BindGroup,
}

fn lookup_tables(host: &GpuState, layout: &BindGroupLayout, bytes: &[u8]) -> BindGroup {
    let table = |label, width, height, format, data: &[u8]| {
        host.device
            .create_texture_with_data(
                &host.queue,
                &TextureDescriptor {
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
                    usage: TextureUsages::TEXTURE_BINDING,
                    view_formats: &[],
                    texture_binding_view_dimension: None,
                },
                TextureDataOrder::LayerMajor,
                data,
            )
            .create_view(&TextureViewDescriptor::default())
    };
    let area = table(
        "SMAA area",
        160,
        80,
        TextureFormat::Rg8Unorm,
        &bytes[..AREA_BYTES],
    );
    let search = table(
        "SMAA search",
        64,
        16,
        TextureFormat::R8Unorm,
        &bytes[AREA_BYTES..],
    );
    host.device.create_bind_group(&BindGroupDescriptor {
        label: Some("SMAA tables"),
        layout,
        entries: &[
            image(0, &area),
            sampling(1, &host.linear_sampler),
            image(2, &search),
            sampling(3, &host.linear_sampler),
        ],
    })
}

impl GpuState {
    pub fn prepare_spatial_post(
        &mut self,
        id: u32,
        source: &str,
        bytes: &[u8],
    ) -> Result<(), String> {
        if !matches!(id, DOF..=DISPLAY | FIRST_CUSTOM..)
            || bytes.len() != if id == WEIGHTS { TABLE_BYTES } else { 0 }
        {
            return Err(format!(
                "invalid post pass {id} or table size {}",
                bytes.len()
            ));
        }
        let spatial = self
            .spatial
            .as_ref()
            .ok_or("prepare spatial rendering before post passes")?;
        if spatial.post.pipelines.contains_key(&(id, false))
            || spatial.post.pipelines.contains_key(&(id, true))
        {
            return Err(format!("post pass {id} was already registered"));
        }
        let device = &self.device;
        let scope = device.push_error_scope(ErrorFilter::Validation);
        let custom = id >= FIRST_CUSTOM;
        let shader = device.create_shader_module(ShaderModuleDescriptor {
            label: Some("spatial post program"),
            source: if custom {
                ShaderSource::Glsl {
                    shader: source.into(),
                    stage: naga::ShaderStage::Fragment,
                    defines: &[],
                }
            } else {
                ShaderSource::Wgsl(source.into())
            },
        });
        if let Some(error) = pollster::block_on(scope.pop()) {
            return Err(format!("camera pass {id}: {error}"));
        }
        let scope = device.push_error_scope(ErrorFilter::Validation);
        let tables = (id == WEIGHTS).then(|| {
            device.create_bind_group_layout(&BindGroupLayoutDescriptor {
                label: Some("SMAA tables"),
                entries: &[
                    sampled(0, false, false),
                    sampler_layout(1, false),
                    sampled(2, false, false),
                    sampler_layout(3, false),
                ],
            })
        });
        let standard = [
            Some(&spatial.layouts.frame),
            Some(&spatial.layouts.composite),
            tables.as_ref(),
        ];
        let authored = [
            None,
            Some(&self.tex_bgl),
            Some(&self.custom_bgl),
            Some(&self.tex_bgl),
        ];
        let layout = device.create_pipeline_layout(&PipelineLayoutDescriptor {
            label: Some("spatial post pass"),
            bind_group_layouts: if custom { &authored } else { &standard },
            immediate_size: 0,
        });
        let intermediate = (!matches!(id, FXAA | BLEND)).then(|| {
            let format = match id {
                EDGES => TextureFormat::Rg8Unorm,
                WEIGHTS => TextureFormat::Rgba8Unorm,
                _ => COLOR,
            };
            let (vertex, fragment) = if custom {
                ((&self.custom_vs_module, "postVertex"), (&shader, "main"))
            } else {
                ((&shader, "fullscreenVertex"), (&shader, "mainFragment"))
            };
            pipeline_stages(
                device,
                &layout,
                vertex,
                fragment,
                Some((format, if id == UP { 2 } else { 0 })),
                None,
            )
        });
        let final_pass = matches!(id, FXAA | BLEND | PIXELATE..=DISPLAY).then(|| {
            pipeline(
                device,
                &shader,
                &layout,
                "fullscreenVertex",
                "mainFragment",
                Some((self.config.format, 1)),
                None,
            )
        });
        let tables = tables.map(|layout| lookup_tables(self, &layout, bytes));
        if let Some(error) = pollster::block_on(scope.pop()) {
            return Err(format!("camera pass {id} pipeline: {error}"));
        }
        let post = &mut self.spatial.as_mut().unwrap().post;
        if let Some(tables) = tables {
            post.tables = Some(tables);
        }
        if let Some(p) = intermediate {
            post.pipelines.insert((id, false), p);
        }
        if let Some(p) = final_pass {
            post.pipelines.insert((id, true), p);
        }
        Ok(())
    }
}

impl Post {
    pub(super) fn new(host: &GpuState, shader: &ShaderModule, layout: &PipelineLayout) -> Self {
        let composite = |format, mode| {
            pipeline(
                &host.device,
                shader,
                layout,
                "fullscreenVertex",
                "compositeFragment",
                Some((format, mode)),
                None,
            )
        };
        Self {
            pipelines: HashMap::from([
                ((COMPOSITE, true), composite(host.config.format, 1)),
                ((COMPOSITE, false), composite(COLOR, 0)),
            ]),
            chains: HashMap::new(),
            targets: HashMap::new(),
            tables: None,
            custom_layout: host.tex_bgl.clone(),
            custom_group: host.custom_bg.clone(),
        }
    }

    pub(super) fn retain(&mut self, views: &HashMap<usize, PreparedView>) {
        self.chains
            .retain(|key, _| views.values().any(|v| v.post.key == *key));
        self.targets.retain(|key, _| {
            self.chains
                .values()
                .any(|chain| chain.passes.iter().any(|pass| pass.output == Some(*key)))
        });
    }

    pub(super) fn forget_target(&mut self, key: TargetKey) {
        self.chains.retain(|k, _| k.target != key);
    }

    pub(super) fn lookup_bytes(&self) -> u64 {
        if self.tables.is_some() {
            TABLE_BYTES as u64
        } else {
            0
        }
    }

    pub(super) fn resident_bytes(&self) -> u64 {
        self.targets
            .keys()
            .map(|key| {
                let bytes = key.format().block_copy_size(None).unwrap();
                u64::from(key.width) * u64::from(key.height) * u64::from(bytes)
            })
            .sum()
    }

    pub(super) fn prepare(
        &mut self,
        device: &Device,
        layout: &BindGroupLayout,
        sampler: &Sampler,
        plan: &Plan,
        scene: &Targets,
        textures: &HashMap<u32, TextureEntry>,
    ) -> Result<(), String> {
        if self.chains.contains_key(&plan.key) {
            return Ok(());
        }
        let settings = plan.key.settings;
        let lut = &textures
            .get(&settings.lut)
            .ok_or("camera LUT released before submission")?
            .view;
        let mut passes = Vec::new();
        for step in plan.key.steps() {
            let id = step.id;
            if !self.pipelines.contains_key(&(id, step.output.is_none())) {
                return Err(format!("camera pass {id} has no prepared pipeline"));
            }
            if let Some(out) = step.output {
                self.targets.entry(out).or_insert_with(|| {
                    super::texture(
                        device,
                        "spatial post scratch",
                        out.format(),
                        out.width,
                        out.height,
                        TextureUsages::RENDER_ATTACHMENT,
                    )
                });
            }
            let input = step.source.map_or(&scene.color, |key| &self.targets[&key]);
            let source = if id >= FIRST_CUSTOM {
                device.create_bind_group(&BindGroupDescriptor {
                    label: Some("camera PostShader input"),
                    layout: &self.custom_layout,
                    entries: &[image(0, input), sampling(1, sampler)],
                })
            } else {
                let extra = step
                    .extra
                    .map_or(&scene.silhouette, |key| &self.targets[&key]);
                device.create_bind_group(&BindGroupDescriptor {
                    label: Some("camera pass inputs"),
                    layout,
                    entries: &[
                        image(5, input),
                        image(6, &scene.depth),
                        sampling(7, sampler),
                        image(
                            8,
                            if id == BLEND {
                                extra
                            } else {
                                &scene.silhouette
                            },
                        ),
                        image(16, extra),
                        image(17, lut),
                        sampling(18, sampler),
                    ],
                })
            };
            passes.push(Pass {
                id,
                flags: step.flags,
                source,
                output: step.output,
            });
        }
        let map = (settings.shader != 0).then(|| textures[&settings.map].bind_group.clone());
        self.chains.insert(plan.key, Chain { passes, map });
        Ok(())
    }
}

impl Spatial {
    pub(super) fn encode_post(
        &self,
        encoder: &mut CommandEncoder,
        view: &PreparedView,
        destination: &TextureView,
        load: LoadOp<Color>,
    ) -> Result<(), String> {
        let (outline, palette) = self.outlines.encode(self, encoder, view)?;
        let chain = self
            .post
            .chains
            .get(&view.post.key)
            .ok_or("camera passes released before replay")?;
        let key = view.key.target;
        for step in &chain.passes {
            let (output, operation) = match step.output {
                Some(target) => (
                    &self.post.targets[&target],
                    if step.id == UP {
                        LoadOp::Load
                    } else {
                        LoadOp::Clear(Color::TRANSPARENT)
                    },
                ),
                None => (destination, load),
            };
            let mut pass = encoder.begin_render_pass(&RenderPassDescriptor {
                label: Some("spatial camera pass"),
                color_attachments: &[Some(color_attachment(output, operation))],
                ..Default::default()
            });
            if step.output.is_none() {
                let size = destination.texture().size();
                let Some((x, y, w, h)) = clamp_scissor(
                    view.x,
                    view.y,
                    key.width,
                    key.height,
                    size.width,
                    size.height,
                ) else {
                    continue;
                };
                pass.set_viewport(x as f32, y as f32, w as f32, h as f32, 0.0, 1.0);
                pass.set_scissor_rect(x, y, w, h);
            }
            pass.set_pipeline(&self.post.pipelines[&(step.id, step.output.is_none())]);
            pass.set_bind_group(1, &step.source, &[]);
            match step.id {
                COMPOSITE => {
                    pass.set_bind_group(0, &self.frame_group, &[view.byte_offset]);
                    pass.set_bind_group(2, outline, &[]);
                }
                FIRST_CUSTOM.. => {
                    pass.set_bind_group(2, &self.post.custom_group, &[view.post.custom_offset]);
                    pass.set_bind_group(3, chain.map.as_ref().unwrap(), &[]);
                }
                _ => {
                    pass.set_bind_group(0, &self.frame_group, &[view.post.offset]);
                    if step.id == WEIGHTS {
                        pass.set_bind_group(2, self.post.tables.as_ref().unwrap(), &[]);
                    }
                }
            }
            let first = if step.id == COMPOSITE {
                palette
            } else {
                step.flags
            };
            pass.draw(0..3, first..first + 1);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn malformed_camera_chain_is_rejected_before_encoding() {
        let target = TargetKey {
            width: 64,
            height: 64,
            shadow: 0,
        };
        let mut view = [0; 64];
        view[43] = 1 << 30;
        let mut data = [0u32; 128];
        let valid = |data: &[u32]| {
            Plan::read(
                bytemuck::cast_slice(data),
                &view,
                target,
                0,
                &HashMap::new(),
            )
            .is_ok()
        };
        assert!(!valid(&data[..7]));
        assert!(valid(&data[..8]));
        data[7] = 16;
        data[64 + 23] = 16;
        data[64 + 48] = 8;
        assert!(valid(&data));
        assert!(!valid(&data[..127]));
        for (word, value) in [
            (7, u32::MAX),
            (7, 1),
            (64 + 22, 1),
            (64 + 43, 3),
            (64 + 53, 5),
            (64 + 48, 0),
        ] {
            let mut corrupt = data;
            corrupt[word] = value;
            assert!(!valid(&corrupt));
        }
        data[64 + 27] = 1.0f32.to_bits();
        data[64 + 41] = 4;
        data[64 + 42] = 2;
        assert!(valid(&data));
        data[64 + 41] = 5;
        assert!(!valid(&data));
        data[64 + 41] = 4;
        data[64 + 48] = 0;
        data[64 + 49] = SHADER << 4 | 8;
        data[64 + 53] = 1;
        assert!(!valid(&data));
        data[64 + 49] = PIXELATE << 4 | 8;
        assert!(valid(&data));
        data[64 + 49] = PIXELATE << 4;
        data[64 + 50] = PIXELATE << 4 | 8;
        data[64 + 53] = 2;
        assert!(!valid(&data));
    }
}
