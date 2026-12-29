//! Selected index spans refer to the color pass's instances, vertices and materials.

use super::{
    DEPTH, Phase, PreparedDraw, PreparedView, Spatial, TargetKey, binding, color_attachment,
    depth_attachment, image, pipeline, sampled, texture,
};
use std::collections::HashMap;
use wgpu::*;

pub(super) const FIELD: TextureFormat = TextureFormat::R32Uint;

pub(super) struct Selection {
    palette: u32,
    jump: u32,
    draws: Vec<PreparedDraw>,
}

impl Selection {
    pub(super) fn read(
        data: &[u8],
        draws: &[PreparedDraw],
        palette: u32,
        styles: u32,
        spans: u32,
        jump: u32,
    ) -> Result<Self, String> {
        let first = palette
            .checked_add(styles * 2)
            .ok_or("outline palette overflow")?;
        let end = first.checked_add(spans).ok_or("outline span overflow")?;
        let table: &[[u32; 4]] = data
            .get(palette as usize * 16..end as usize * 16)
            .and_then(|bytes| bytemuck::try_cast_slice(bytes).ok())
            .ok_or_else(|| format!("invalid outline rows {palette}..{end}"))?;
        let (colors, ranges) = table.split_at(styles as usize * 2);
        let mut width = 0.0f32;
        for (i, [color, opacity]) in colors.as_chunks::<2>().0.iter().enumerate() {
            let pixels = f32::from_bits(color[3]);
            if !(pixels > 0.0 && pixels <= 127.0)
                || !color[..3]
                    .iter()
                    .chain(&opacity[..2])
                    .all(|&v| (0.0..=1.0).contains(&f32::from_bits(v)))
            {
                return Err(format!("invalid outline style {}", i + 1));
            }
            width = width.max(pixels);
        }
        if jump != 1 << (width.ceil() as u32).ilog2() {
            return Err(format!("outline jump {jump} does not match width {width}"));
        }
        // The writer appends each color instance once. A reference must resolve
        // to exactly one draw in this camera, including when other views share its palette.
        if draws
            .windows(2)
            .any(|w| w[0].first + w[0].count > w[1].first)
        {
            return Err("overlapping or unordered spatial instance ranges".into());
        }
        let mut mask: Vec<PreparedDraw> = Vec::new();
        let mut previous = None;
        for (i, &[instance, style, start, count]) in ranges.iter().enumerate() {
            let index = draws.partition_point(|draw| draw.first <= instance);
            let draw = draws[..index]
                .last()
                .filter(|draw| instance < draw.first + draw.count)
                .ok_or_else(|| format!("outline span {i}: unknown instance {instance}"))?;
            if !Phase::Opaque.includes(draw.flags)
                || !(1..=styles).contains(&style)
                || !start.is_multiple_of(3)
                || count == 0
                || !count.is_multiple_of(3)
                || start
                    .checked_add(count)
                    .is_none_or(|end| end > draw.index_count)
            {
                return Err(format!("invalid outline span {i} for mesh {}", draw.mesh));
            }
            let key = (index, start, count);
            if previous == Some(key) {
                mask.last_mut().unwrap().count += 1;
                continue;
            }
            previous = Some(key);
            mask.push(PreparedDraw {
                first_index: draw.first_index + start,
                index_count: count,
                first: first + i as u32,
                count: 1,
                ..*draw
            });
        }
        Ok(Self {
            palette,
            jump,
            draws: mask,
        })
    }

    fn fields(&self) -> usize {
        // A one-pixel line resolves straight from the seed pass.
        if self.jump == 1 { 1 } else { 2 }
    }
}

struct Field {
    view: TextureView,
    group: BindGroup,
}

struct Targets {
    depth: TextureView,
    fields: Vec<Field>,
}

pub(super) struct Outlines {
    pub(super) layout: BindGroupLayout,
    flood: RenderPipeline,
    empty: BindGroup,
    targets: HashMap<(u32, u32), Targets>,
}

fn inputs(
    device: &Device,
    layout: &BindGroupLayout,
    field: &TextureView,
    depth: &TextureView,
) -> BindGroup {
    device.create_bind_group(&BindGroupDescriptor {
        label: Some("spatial outline inputs"),
        layout,
        entries: &[image(14, field), image(15, depth)],
    })
}

impl Outlines {
    pub(super) fn new(device: &Device, shader: &ShaderModule, depth: &TextureView) -> Self {
        let layout = device.create_bind_group_layout(&BindGroupLayoutDescriptor {
            label: Some("spatial outline inputs"),
            entries: &[
                binding(
                    14,
                    ShaderStages::FRAGMENT,
                    BindingType::Texture {
                        sample_type: TextureSampleType::Uint,
                        view_dimension: TextureViewDimension::D2,
                        multisampled: false,
                    },
                ),
                sampled(15, true, false),
            ],
        });
        let flood_layout = device.create_pipeline_layout(&PipelineLayoutDescriptor {
            label: Some("spatial outline flood"),
            bind_group_layouts: &[None, None, Some(&layout)],
            immediate_size: 0,
        });
        let flood = pipeline(
            device,
            shader,
            &flood_layout,
            "fullscreenVertex",
            "outlineFloodFragment",
            Some((FIELD, 0)),
            None,
        );
        let blank = texture(
            device,
            "empty outline",
            FIELD,
            1,
            1,
            TextureUsages::TEXTURE_BINDING,
        );
        let empty = inputs(device, &layout, &blank, depth);
        Self {
            layout,
            flood,
            empty,
            targets: HashMap::new(),
        }
    }

    pub(super) fn prepare(&mut self, device: &Device, key: TargetKey, selection: &Selection) {
        let size = (key.width, key.height);
        let create = |label, format| {
            texture(
                device,
                label,
                format,
                size.0,
                size.1,
                TextureUsages::RENDER_ATTACHMENT,
            )
        };
        let targets = self.targets.entry(size).or_insert_with(|| Targets {
            depth: create("spatial selection depth", DEPTH),
            fields: Vec::with_capacity(2),
        });
        while targets.fields.len() < selection.fields() {
            let view = create("spatial outline field", FIELD);
            let group = inputs(device, &self.layout, &view, &targets.depth);
            targets.fields.push(Field { view, group });
        }
    }

    pub(super) fn retain(&mut self, views: &HashMap<usize, PreparedView>) {
        self.targets.retain(|&size, targets| {
            let needed = views
                .values()
                .filter(|view| (view.key.target.width, view.key.target.height) == size)
                .filter_map(|view| view.selection.as_ref().map(Selection::fields))
                .max()
                .unwrap_or(0);
            targets.fields.truncate(needed);
            needed > 0
        });
    }

    pub(super) fn resident_bytes(&self) -> (u64, u64) {
        let mut color = 0;
        let mut depth = 0;
        for (&(width, height), targets) in &self.targets {
            let bytes = u64::from(width) * u64::from(height) * 4;
            color += bytes * targets.fields.len() as u64;
            depth += bytes;
        }
        (color, depth)
    }

    pub(super) fn encode(
        &self,
        spatial: &Spatial,
        encoder: &mut CommandEncoder,
        view: &PreparedView,
    ) -> Result<(&BindGroup, u32), String> {
        let Some(selection) = &view.selection else {
            return Ok((&self.empty, 0));
        };
        let key = view.key.target;
        let targets = &self.targets[&(key.width, key.height)];
        let fields = &targets.fields;
        {
            let mut pass = encoder.begin_render_pass(&RenderPassDescriptor {
                label: Some("spatial selection"),
                color_attachments: &[Some(color_attachment(
                    &fields[0].view,
                    LoadOp::Clear(Color::TRANSPARENT),
                ))],
                depth_stencil_attachment: Some(depth_attachment(
                    &targets.depth,
                    LoadOp::Clear(0.0),
                )),
                ..Default::default()
            });
            pass.set_bind_group(0, &spatial.frame_group, &[view.byte_offset]);
            spatial.draw_geometry(&mut pass, &selection.draws, Phase::Outline)?;
        }
        let mut jump = selection.jump;
        let mut source = 0;
        while jump > 1 {
            let destination = 1 - source;
            let mut pass = encoder.begin_render_pass(&RenderPassDescriptor {
                label: Some("spatial outline flood"),
                color_attachments: &[Some(color_attachment(
                    &fields[destination].view,
                    LoadOp::Clear(Color::TRANSPARENT),
                ))],
                ..Default::default()
            });
            pass.set_pipeline(&self.flood);
            pass.set_bind_group(2, &fields[source].group, &[]);
            pass.draw(0..3, jump..jump + 1);
            source = destination;
            jump >>= 1;
        }
        Ok((&fields[source].group, selection.palette))
    }
}

#[cfg(test)]
mod tests {
    use super::super::{MaterialKey, SHADOW_ONLY};
    use super::*;

    #[test]
    fn outline_records_only_address_submitted_opaque_triangles() {
        let draw = PreparedDraw {
            mesh: 7,
            first_index: 12,
            index_count: 6,
            first: 8,
            count: 2,
            flags: 0,
            program: 0,
            shadow_program: 0,
            material: MaterialKey {
                textures: [0; 7],
                samplers: 0,
            },
        };
        let check = |flags, span| {
            let mut table = [[0; 4]; 43];
            table[40] = [0, 0, 0, 3.5f32.to_bits()];
            table[41] = [1f32.to_bits(), 0, 0, 0];
            table[42] = span;
            Selection::read(
                bytemuck::cast_slice(&table),
                &[PreparedDraw { flags, ..draw }],
                40,
                1,
                1,
                4,
            )
        };
        let valid = [9, 1, 3, 3];
        assert!(check(0, valid).is_ok());
        assert!(check(SHADOW_ONLY, valid).is_err());
        assert!(check(1, valid).is_err());
        for invalid in [
            [7, 1, 3, 3],
            [10, 1, 0, 3],
            [9, 2, 0, 3],
            [9, 1, 1, 3],
            [9, 1, 3, 6],
            [9, 1, u32::MAX, 3],
        ] {
            assert!(check(0, invalid).is_err(), "{invalid:?}");
        }
    }
}
