//! Explicit inspection replays only the selected camera into private linear targets.
use super::{
    GpuState, INSPECT_GEOMETRY, INSPECT_SURFACE, LIGHT_COUNT, Output, PreparedView, Spatial,
};
use std::iter::zip;
use wgpu::util::{BufferInitDescriptor, DeviceExt};
use wgpu::*;

// All shared image pages and managed material copies have four bytes per texel.
pub(super) fn rgba_bytes(size: Extent3d, levels: u32) -> u64 {
    (0..levels)
        .map(|mip| {
            let extent = size.mip_level_size(mip, TextureDimension::D2);
            u64::from(extent.width)
                * u64::from(extent.height)
                * u64::from(size.depth_or_array_layers)
                * 4
        })
        .sum()
}

// The three lighting controls are RGBA16Float. Each optional surface
// contributes a further RGBA16Float texel followed by a single R8 byte.
fn pack_samples(mapped: &[u8], selected: bool, out: &mut [u8]) {
    let stride = COPY_BYTES_PER_ROW_ALIGNMENT as usize;
    let (colors, surfaces) = out.split_at_mut(24);
    let (color_rows, surface_rows) = mapped.split_at(3 * stride);
    for (rgba, row) in zip(
        colors.as_chunks_mut::<8>().0,
        color_rows.chunks_exact(stride),
    ) {
        rgba.copy_from_slice(&row[..8]);
    }
    if !selected {
        colors[8..].fill(0);
    }
    for (sample, rows) in zip(
        surfaces.as_chunks_mut::<9>().0,
        surface_rows.chunks_exact(2 * stride),
    ) {
        sample[..8].copy_from_slice(&rows[..8]);
        sample[8] = rows[stride];
    }
}

impl GpuState {
    fn submitted_view(&self, offset: u32) -> Option<(&Spatial, &PreparedView)> {
        let spatial = self.spatial.as_ref()?;
        let view = spatial
            .views
            .values()
            .find(|view| view.byte_offset == offset)?;
        self.last_submission.map(|_| (spatial, view))
    }

    pub fn spatial_target_bytes(&self) -> [f64; 5] {
        let canvas =
            self.canvas
                .as_ref()
                .map_or(0, |canvas| rgba_bytes(canvas.view.texture().size(), 1)) as f64;
        let Some(spatial) = &self.spatial else {
            return [canvas, 0.0, 0.0, 0.0, canvas];
        };
        let (mut color, mut depth) = spatial.outlines.resident_bytes();
        color += spatial.post.resident_bytes();
        color += spatial
            .decals
            .values()
            .map(|pages| pages.bytes)
            .sum::<u64>();
        for (key, target) in &spatial.targets {
            let pixels = u64::from(key.width) * u64::from(key.height);
            // HDR + silhouette, reversed depth, optional opaque snapshots and sun.
            color += pixels * (9 + 8 * u64::from(target.opaque_color.is_some()));
            depth += pixels * (4 + 4 * u64::from(target.opaque_depth.is_some()));
            depth += u64::from(key.shadow).pow(2) * 4;
        }
        let local = spatial
            .shadows
            .values()
            .map(|set| u64::from(set.resident_bytes()))
            .sum::<u64>();
        // Model images share the sprite registry. Count each physical page once,
        // including mipmaps and the independently allocated material conversions.
        let images = self
            .textures
            .iter()
            .filter(|(id, page)| {
                **id > super::super::GLYPH_ATLAS_TEX_ID
                    && page.source != super::TextureSource::RenderTarget
            })
            .map(|(_, page)| &page.texture)
            .chain(spatial.material_images.values().map(TextureView::texture))
            .map(|texture| rgba_bytes(texture.size(), texture.mip_level_count()))
            .sum::<u64>()
            + spatial.post.lookup_bytes();
        [
            color as f64 + canvas,
            depth as f64,
            local as f64,
            images as f64,
            canvas,
        ]
    }

    pub fn spatial_shadow_stats(&self, offset: u32) -> Option<[u32; 18]> {
        let (spatial, view) = self.submitted_view(offset)?;
        let mut stats = [0; 18];
        if let Some(key) = view.key.local {
            let shadow = spatial
                .shadows
                .get(&key)?
                .stats(&spatial.draws[view.draws.clone()])?;
            stats[..17].copy_from_slice(&shadow);
        }
        if view.prepare_decals != 0 {
            let texture = spatial.decals.get(&view.key.decals)?.view.texture();
            // Each layer has one base draw and one fullscreen triangle per remaining mip.
            stats[17] = texture.mip_level_count() * texture.depth_or_array_layers();
        }
        Some(stats)
    }

    pub(crate) fn readback_spatial_sample(
        &self,
        offset: u32,
        index: u32,
        x: u32,
        y: u32,
        out: &mut [u8],
    ) -> Result<bool, String> {
        let Some((spatial, view)) = self.submitted_view(offset) else {
            return Ok(false);
        };
        let target = view.key.target;
        let count = view.lights.flags & LIGHT_COUNT;
        let selected = index != u32::MAX;
        if x >= target.width || y >= target.height || (selected && index >= count) {
            return Err(format!(
                "camera at {offset}: pixel ({x},{y}) or light {index} outside {}x{} view with {} lights",
                target.width, target.height, count
            ));
        }
        let original = spatial
            .scenes
            .get(&view.key)
            .ok_or("spatial lighting released before inspection")?;
        let scope = self.device.push_error_scope(ErrorFilter::Validation);
        let targets = spatial.view_targets(&self.device, target, view.reads, true);
        let scene = spatial.scene_bindings(
            &self.device,
            &self.textures,
            view.key,
            &targets,
            &original.probes,
        )?;
        let scratch = self.device.create_buffer(&BufferDescriptor {
            label: Some("inspection frame"),
            size: spatial.frame_bytes,
            usage: BufferUsages::COPY_DST | BufferUsages::UNIFORM | BufferUsages::STORAGE,
            mapped_at_creation: false,
        });
        let frame = spatial.layouts.frame_group(&self.device, &scratch);
        // Give each one-pixel blit a separate aligned row on Metal.
        let stride = u64::from(COPY_BYTES_PER_ROW_ALIGNMENT);
        let surfaces = (out.len() as u64 - 24) / 9;
        let staging = self.device.create_buffer(&BufferDescriptor {
            label: Some("lighting samples"),
            size: (3 + 2 * surfaces) * stride,
            usage: BufferUsages::COPY_DST | BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let copy = |encoder: &mut CommandEncoder, source: &TextureView, row: u64| {
            encoder.copy_texture_to_buffer(
                TexelCopyTextureInfo {
                    origin: Origin3d { x, y, z: 0 },
                    ..source.texture().as_image_copy()
                },
                TexelCopyBufferInfo {
                    buffer: &staging,
                    layout: TexelCopyBufferLayout {
                        offset: row * stride,
                        bytes_per_row: Some(COPY_BYTES_PER_ROW_ALIGNMENT),
                        ..Default::default()
                    },
                },
                Extent3d::default(),
            );
        };
        let mut encoder = self
            .device
            .create_command_encoder(&CommandEncoderDescriptor {
                label: Some("local lighting inspection"),
            });
        let source = &spatial.frame_buffer;
        encoder.copy_buffer_to_buffer(source, 0, &scratch, 0, spatial.frame_bytes);
        if surfaces > 0 {
            // Change just the inspection flags between passes. A queue write
            // would apply before all passes in the same submission.
            let at = u64::from(offset) + 43 * 4;
            let flags = view.lights.flags | INSPECT_SURFACE;
            let modes = self.device.create_buffer_init(&BufferInitDescriptor {
                label: Some("surface inspection flags"),
                contents: bytemuck::cast_slice(&[flags, flags | INSPECT_GEOMETRY]),
                usage: BufferUsages::COPY_SRC,
            });
            for i in 0..surfaces {
                encoder.copy_buffer_to_buffer(&modes, i * 4, &scratch, at, 4);
                spatial.draw_color(
                    &mut encoder,
                    view,
                    &targets,
                    &scene,
                    &frame,
                    Output::Surface { x, y },
                )?;
                copy(&mut encoder, &targets.color, 3 + i * 2);
                copy(&mut encoder, &targets.silhouette, 4 + i * 2);
            }
            encoder.copy_buffer_to_buffer(source, at, &scratch, at, 4);
        }
        spatial.draw_sun(&mut encoder, view, &targets)?;
        let lit = |encoder: &mut CommandEncoder, row| -> Result<(), String> {
            spatial.draw_color(encoder, view, &targets, &scene, &frame, Output::Lit)?;
            copy(encoder, &targets.color, row);
            Ok(())
        };
        lit(&mut encoder, 0)?;
        if selected {
            let light = view.lights.start + 64 * u64::from(index);
            let intensity = light + 3 * 4;
            encoder.clear_buffer(&scratch, intensity, Some(4));
            lit(&mut encoder, 1)?;
            encoder.copy_buffer_to_buffer(source, intensity, &scratch, intensity, 4);
            // The same row holds ground radiance for a hemisphere light.
            // Live and baked sun depth may belong to different lights.
            if index >= view.lights.first_local {
                encoder.clear_buffer(&scratch, light + 14 * 4, Some(4));
            }
            if view.lights.sun == Some(index) {
                encoder.clear_buffer(&scratch, u64::from(offset) + 63 * 4, Some(4));
            }
            if view.lights.baked == Some(index) {
                encoder.clear_buffer(&scratch, light + 12 * 4, Some(4));
            }
            lit(&mut encoder, 2)?;
        }
        self.queue.submit([encoder.finish()]);
        if let Some(err) = pollster::block_on(scope.pop()) {
            return Err(format!(
                "camera at {offset}: lighting inspection failed: {err}"
            ));
        }
        let mapped = self.map_readback(&staging)?;
        pack_samples(&mapped, selected, out);
        drop(mapped);
        staging.unmap();
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn readback_returns_complete_texels_and_preserves_adjacent_bytes() {
        let stride = COPY_BYTES_PER_ROW_ALIGNMENT as usize;
        let mut rows = vec![0; 7 * stride];
        for (i, row) in rows.chunks_exact_mut(stride).enumerate() {
            row[..8].fill(i as u8 + 1);
        }
        for size in [24, 33, 42] {
            let mut result = [255; 43];
            pack_samples(&rows, true, &mut result[..size]);
            assert_eq!(&result[..8], &[1; 8]);
            assert_eq!(&result[8..16], &[2; 8]);
            assert_eq!(&result[16..24], &[3; 8]);
            if size >= 33 {
                assert_eq!(&result[24..32], &[4; 8]);
                assert_eq!(result[32], 5);
            }
            if size == 42 {
                assert_eq!(&result[33..41], &[6; 8]);
                assert_eq!(result[41], 7);
            }
            assert_eq!(result[size], 255);
        }
        let mut result = [255; 42];
        pack_samples(&rows, false, &mut result);
        assert_eq!(&result[8..24], &[0; 16]);
        assert_eq!(result[41], 7);
    }
}
