//! One filtered array for all receivers using the same ordered image set.
use super::{LIGHT_COUNT, Spatial, TextureEntry, TextureSource, color_attachment};
use std::collections::HashMap;
use wgpu::*;

#[derive(PartialEq, Eq)]
struct Source {
    frame: [u32; 12],
    revision: u64,
}

pub(super) struct DecalPages {
    sources: Vec<Source>,
    inputs: Vec<BindGroup>,
    pub view: TextureView,
    pub bytes: u64,
}

impl DecalPages {
    pub fn uses(&self, id: u32) -> bool {
        self.sources.iter().any(|source| source.frame[0] == id)
    }

    pub fn count(&self) -> usize {
        self.sources.len()
    }
}

fn source_rows<'a>(data: &'a [u8], camera: &[u32; 64]) -> Result<(u32, &'a [[u32; 12]]), String> {
    if camera[43] & 0x2000_0000 == 0 {
        return Ok((0, &[]));
    }
    let count = camera[43] & LIGHT_COUNT;
    let post = if camera[43] & 0x4000_0000 == 0 { 0 } else { 2 };
    let header = (camera[42] as usize + count as usize * 4 + post + 1) * 16;
    let descriptor: &[u32; 4] = data
        .get(header..header + 16)
        .and_then(|row| bytemuck::try_from_bytes(row).ok())
        .ok_or_else(|| format!("invalid spatial metadata at {header}"))?;
    let first = descriptor[2];
    let pages = descriptor[3] as usize;
    if (first == 0) != (pages == 0) {
        return Err("incomplete spatial decal page table".into());
    }
    let start = first as usize * 16;
    let rows = data
        .get(start..start + pages * 48)
        .and_then(|bytes| bytemuck::try_cast_slice(bytes).ok())
        .ok_or_else(|| format!("invalid spatial decal page range {first} + {pages}"))?;
    Ok((first, rows))
}

pub(super) fn validate_marks(
    data: &[u8],
    first: u32,
    count: u32,
    layers: usize,
) -> Result<(), String> {
    let start = first as usize * 16;
    let marks: &[[u32; 4]] = data
        .get(start..start + count as usize * 16)
        .and_then(|bytes| bytemuck::try_cast_slice(bytes).ok())
        .ok_or_else(|| format!("invalid decal references: {first} + {count}"))?;
    for &[row, color, normal, _] in marks {
        if row == 0
            || row as usize + 8 > data.len() / 16
            || color as usize >= layers
            || normal as usize > layers
        {
            return Err(format!(
                "invalid spatial decal at row {row}, paint {color}, normal {normal}, layers {layers}"
            ));
        }
    }
    Ok(())
}

impl Spatial {
    /// Cache image conversions independently of moving, reordered and expired projectors.
    pub(super) fn decal_pages(
        &mut self,
        device: &Device,
        textures: &HashMap<u32, TextureEntry>,
        data: &[u8],
        camera: &[u32; 64],
        destination: u32,
    ) -> Result<(u64, u32), String> {
        let (first, frames) = source_rows(data, camera)?;
        if frames.is_empty() {
            return Ok((0, 0));
        }
        let limits = device.limits();
        let mut size = Extent3d {
            width: 0,
            height: 0,
            depth_or_array_layers: frames.len() as u32,
        };
        if size.depth_or_array_layers > limits.max_texture_array_layers {
            return Err(format!("too many spatial decal layers: {}", frames.len()));
        }
        let mut sources = Vec::with_capacity(frames.len());
        for &frame in frames {
            let [id, flags, x, y, w, h, fw, fh, tx, ty, ..] = frame;
            let page = textures
                .get(&id)
                .ok_or_else(|| format!("missing spatial decal texture {id}"))?;
            if id == 0
                || id == destination
                || page.source == TextureSource::Layers
                || flags > 7
                || fw == 0
                || fh == 0
                || w.max(h) > limits.max_texture_dimension_2d
                || x as u64 + fw as u64 > page.width as u64
                || y as u64 + fh as u64 > page.height as u64
                || tx as u64 + fw as u64 > w as u64
                || ty as u64 + fh as u64 > h as u64
            {
                return Err(format!(
                    "invalid spatial decal texture {id}, region {x},{y} {fw}x{fh} in {w}x{h}"
                ));
            }
            size.width = size.width.max(w);
            size.height = size.height.max(h);
            sources.push(Source {
                frame,
                revision: page.revision,
            });
        }
        for (&key, pages) in &mut self.decals {
            if pages.sources == sources {
                return Ok((key, 0));
            }
            // A live camera texture may change every submission. Its image and
            // bind group survive a write. Never overwrite another view's inputs.
            if pages.sources.len() == sources.len()
                && pages
                    .sources
                    .iter()
                    .zip(&sources)
                    .all(|(a, b)| a.frame == b.frame)
                && !self.views.values().any(|view| view.key.decals == key)
            {
                pages.sources = sources;
                return Ok((key, first));
            }
        }
        let key = self.decals.keys().max().copied().unwrap_or(0) + 1;
        let levels = size.max_mips(TextureDimension::D2);
        let bytes = super::inspection::rgba_bytes(size, levels);
        // Match graphics3d's device residency limit at the command boundary.
        if bytes > 384 * 1024 * 1024 {
            return Err(format!(
                "spatial decal array exceeds device budget: {bytes} bytes"
            ));
        }
        let texture = device.create_texture(&TextureDescriptor {
            label: Some("spatial decal pages"),
            size,
            mip_level_count: levels,
            sample_count: 1,
            dimension: TextureDimension::D2,
            format: TextureFormat::Rgba8UnormSrgb,
            usage: TextureUsages::RENDER_ATTACHMENT | TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
            texture_binding_view_dimension: None,
        });
        let view = texture.create_view(&TextureViewDescriptor {
            dimension: Some(TextureViewDimension::D2Array),
            ..Default::default()
        });
        let inputs = sources
            .iter()
            .map(|s| textures[&s.frame[0]].bind_group.clone())
            .collect();
        self.decals.insert(
            key,
            DecalPages {
                sources,
                inputs,
                view,
                bytes,
            },
        );
        Ok((key, first))
    }

    // Encode in camera order so earlier render targets are complete before sampling.
    pub(super) fn encode_decals(
        &self,
        device: &Device,
        encoder: &mut CommandEncoder,
        key: u64,
        first: u32,
    ) {
        let pages = &self.decals[&key];
        let texture = pages.view.texture();
        for (i, source) in pages.inputs.iter().enumerate() {
            let target = texture.create_view(&TextureViewDescriptor {
                dimension: Some(TextureViewDimension::D2),
                array_layer_count: Some(1),
                base_array_layer: i as u32,
                mip_level_count: Some(1),
                ..Default::default()
            });
            let mut pass = encoder.begin_render_pass(&RenderPassDescriptor {
                label: Some("prepare spatial decal image"),
                color_attachments: &[Some(color_attachment(
                    &target,
                    LoadOp::Clear(Color::TRANSPARENT),
                ))],
                ..Default::default()
            });
            pass.set_pipeline(&self.decal_pipeline);
            pass.set_bind_group(0, &self.frame_group, &[0]);
            pass.set_bind_group(2, source, &[]);
            let row = first + i as u32 * 3;
            pass.draw(0..3, row..row + 1);
        }
        self.encode_mips(device, encoder, texture, false);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn camera_pages_follow_lights_and_post_and_bound_each_mark() {
        let mut frame = [0u32; 112];
        frame[42] = 16;
        frame[43] = 0x6000_0001;
        frame[94] = 24;
        frame[95] = 1;
        frame[96] = 7;
        let read = |words: &[u32]| {
            source_rows(bytemuck::cast_slice(words), words[..64].try_into().unwrap())
                .map(|(first, pages)| (first, pages[0][0]))
        };
        assert_eq!(read(&frame), Ok((24, 7)));
        assert!(read(&frame[..107]).is_err());
        frame[108..112].copy_from_slice(&[1, 0, 1, 0]);
        let validate = |words: &[u32]| validate_marks(bytemuck::cast_slice(words), 27, 1, 1);
        assert!(validate(&frame).is_ok());
        assert!(validate(&frame[..111]).is_err());
        frame[110] = 2;
        assert!(validate(&frame).is_err());
        frame[110] = 0;
        frame[109] = 1;
        assert!(validate(&frame).is_err());
        frame[109] = 0;
        frame[108] = u32::MAX;
        assert!(validate(&frame).is_err());
    }
}
