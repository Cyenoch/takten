//! Local light depth is cached per physical layer and per receiving view.

use super::{
    BEND_ROW_BYTES, DEPTH, Mesh, Phase, PreparedDraw, PreparedView, STREAM_MESH, Spatial,
    TextureEntry, block, depth_attachment,
};
use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use wgpu::*;

pub(super) const STATIC: u32 = 1 << 7;
const MAX_FACES: usize = 24;
const CONSTANT_COVERAGE: u32 = 1;
const CAMERA_INDEPENDENT: u32 = 2;

// The material compiler proves that this program neither clips nor changes
// coverage. Keep sidedness, skinning, morphs and cutaways in the built-in pass.
pub(super) fn depth_program(material: &[u32; 64]) -> u32 {
    if material[43] & CONSTANT_COVERAGE != 0 && f32::from_bits(material[7]) == 0.0 {
        0
    } else {
        material[40]
    }
}

#[derive(Clone, Copy, Hash, PartialEq, Eq)]
pub(super) struct ShadowLayout {
    pub destination: u32,
    pub camera: u32,
    pub generation: u32,
    pub faces: u32,
    pub point_faces: u32,
    pub point_size: u32,
}

impl ShadowLayout {
    pub(super) fn validate(&self, data: &[u8], offset: u32) -> Result<(), String> {
        let mut point = [0; 6];
        for i in 0..self.faces {
            let at = offset
                .checked_add(256 * i)
                .ok_or("shadow face offset overflow")?;
            let words = block(data, at)?;
            let id = [
                words[60], words[61], words[63], words[56], words[57], words[58],
            ];
            let expected = if i < self.point_faces { i % 6 } else { 6 };
            if expected == 0 {
                point = id;
            }
            let cotangent = f32::from_bits(words[56]);
            let near = f32::from_bits(words[57]);
            let far = f32::from_bits(words[58]);
            if words[62] != expected
                || (expected < 6 && id != point)
                || !words[44..59].iter().all(|v| f32::from_bits(*v).is_finite())
                || cotangent <= 0.0
                || near <= 0.0
                || near >= far
            {
                return Err(format!(
                    "camera {}, light {}, face {i}: invalid local shadow projection or face order",
                    self.camera, id[0],
                ));
            }
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
struct Stamp {
    resources: u64,
    state: u64,
}

#[derive(Default)]
struct Accumulator {
    resources: DefaultHasher,
    state: DefaultHasher,
}

impl Accumulator {
    fn finish(self) -> Stamp {
        Stamp {
            state: self.state.finish(),
            resources: self.resources.finish(),
        }
    }
}

#[derive(Default)]
struct FaceCasters {
    stationary: Option<Accumulator>,
    moving: Option<Accumulator>,
}

pub(super) struct DepthInputs<'a> {
    pub material: &'a [u32; 64],
    pub material_offset: u32,
    pub foliage: u32,
    pub origins: &'a [[u32; 4]],
}

#[derive(Default)]
pub(super) struct Casters {
    instances: Vec<(Stamp, u32)>,
    bend: Option<(usize, usize, u64)>,
}

impl Casters {
    pub(super) fn clear(&mut self) {
        self.instances.clear();
        self.bend = None;
    }

    // The field is shared within a view. Hash its bytes once and never its
    // address: other uploads can move the same field between frames.
    fn hash_foliage(
        &mut self,
        state: &mut DefaultHasher,
        data: &[u8],
        at: u32,
        view_offset: u32,
    ) -> Result<(), String> {
        let start = at as usize * 16;
        let profile: &[u32; 16] = bytemuck::from_bytes(&data[start..start + 64]);
        profile[..14].hash(state);
        if f32::from_bits(profile[7]) > f32::from_bits(profile[6]) {
            block(data, view_offset)?[12..15].hash(state);
        }
        let field = profile[14] as usize * 16;
        if field != 0 {
            profile[15].hash(state);
            let len = (profile[15] >> 16) as usize * BEND_ROW_BYTES;
            let stamp = match self.bend {
                Some((offset, bytes, stamp)) if offset == field && bytes == len => stamp,
                _ => {
                    let mut hasher = DefaultHasher::new();
                    data[field..field + len].hash(&mut hasher);
                    let stamp = hasher.finish();
                    self.bend = Some((field, len, stamp));
                    stamp
                }
            };
            stamp.hash(state);
        }
        Ok(())
    }

    // Hash the inputs read by the depth shader once per instance. Offsets in
    // the upload stream, color-only flags and light intensity are not inputs.
    pub(super) fn add(
        &mut self,
        data: &[u8],
        view: &PreparedView,
        draw: &PreparedDraw,
        inputs: DepthInputs<'_>,
        mesh: &Mesh,
        textures: &HashMap<u32, TextureEntry>,
    ) -> Result<(), String> {
        let mut resources = DefaultHasher::new();
        if draw.mesh & STREAM_MESH != 0 {
            let end = (draw.mesh & !STREAM_MESH) as usize * 4;
            data[mesh.base_vertex as usize * 36..end].hash(&mut resources);
            data[end + 8..mesh.range.end as usize * 4].hash(&mut resources);
        } else {
            mesh.revision.hash(&mut resources);
        }

        let mut state = DefaultHasher::new();
        let DepthInputs {
            material,
            material_offset,
            foliage,
            origins,
        } = inputs;
        if foliage != 0 {
            self.hash_foliage(&mut state, data, foliage, view.byte_offset)?;
        }
        let cutaway = f32::from_bits(material[27]) > 0.0 && f32::from_bits(material[31]) != 0.0;
        let view_dependent =
            cutaway || (draw.shadow_program != 0 && material[43] & CAMERA_INDEPENDENT == 0);
        if view_dependent {
            let camera = block(data, view.byte_offset)?;
            // The depth shader selects either the relative origin or the rounded eye.
            origins.is_empty().hash(&mut state);
            camera[..12].hash(&mut state);
            if origins.is_empty() {
                camera[12..15].hash(&mut state);
            }
            camera[15..20].hash(&mut state);
            camera[40..42].hash(&mut state);
        }
        if cutaway {
            material[24..32].hash(&mut state);
        }
        material[20].hash(&mut state); // Winding / sidedness.
        if mesh.layout & 4 != 0 {
            material[19].hash(&mut state); // Terrain morph.
        }
        if draw.shadow_program != 0 {
            draw.shadow_program.hash(&mut state);
            material[..24].hash(&mut state);
            let start = material_offset as usize + 48 * 4;
            let uniforms = data
                .get(start..start + material[42] as usize * 16)
                .ok_or_else(|| {
                    format!(
                        "mesh {}: invalid shadow material uniforms at {start}",
                        draw.mesh
                    )
                })?;
            uniforms.hash(&mut state);
            draw.material.hash(&mut resources);
            for id in &draw.material.textures {
                textures[id].revision.hash(&mut resources);
            }
        } else if f32::from_bits(material[7]) > 0.0 {
            material[3].hash(&mut state);
            material[7].hash(&mut state);
            material[12..16].hash(&mut state);
            (draw.material.samplers & 15).hash(&mut resources);
            textures[&draw.material.textures[0]]
                .revision
                .hash(&mut resources);
        }
        let resources = resources.finish();
        let start = draw.first as usize * 64;
        let instances: &[[u32; 16]] =
            bytemuck::cast_slice(&data[start..start + draw.count as usize * 64]);
        for (index, instance) in instances.iter().enumerate() {
            let mat = f32::from_bits(instance[12]);
            let layout = f32::from_bits(instance[14]) as u32;
            if mat != (material_offset / 16) as f32 || layout & 31 != mesh.layout {
                return Err(format!(
                    "mesh {}: inconsistent shadow material or vertex layout",
                    draw.mesh
                ));
            }
            let mut pose = state.clone();
            if let Some(row) = origins.get(index) {
                if view_dependent {
                    row[..3].hash(&mut pose);
                }
                // Detail dithering uses the light raster independently of the camera.
                if f32::from_bits(row[3]) != 0.0 {
                    row[3].hash(&mut pose);
                }
            }
            instance[..12].hash(&mut pose);
            layout.hash(&mut pose);
            ((f32::from_bits(instance[15]) as u32) >> 2).hash(&mut pose);
            if !mesh.joints.is_empty() {
                let offset = f32::from_bits(instance[13]);
                if !(offset >= 1.0 && offset <= (data.len() / 16) as f32 && offset.fract() == 0.0) {
                    return Err(format!(
                        "mesh {}: invalid shadow palette offset {offset}",
                        draw.mesh
                    ));
                }
                for &joint in &mesh.joints {
                    let start = offset as usize * 16 + usize::from(joint) * 48;
                    let matrix = data.get(start..start + 48).ok_or_else(|| {
                        format!(
                            "mesh {}: missing shadow palette joint {joint} at {start}",
                            draw.mesh
                        )
                    })?;
                    matrix.hash(&mut pose);
                }
            }
            self.instances.push((
                Stamp {
                    resources,
                    state: pose.finish(),
                },
                draw.flags,
            ));
        }
        Ok(())
    }

    fn collect(&mut self) -> [FaceCasters; MAX_FACES] {
        // Batching and sorted color draws can change when the camera moves.
        // Nearest depth depends on membership, not that order.
        self.instances.sort_unstable();
        let mut faces: [FaceCasters; MAX_FACES] = Default::default();
        for &(stamp, flags) in &self.instances {
            let mut mask = flags >> 8;
            while mask != 0 {
                let face = &mut faces[mask.trailing_zeros() as usize];
                mask &= mask - 1;
                let group = if flags & STATIC != 0 {
                    &mut face.stationary
                } else {
                    &mut face.moving
                };
                let hash = group.get_or_insert_default();
                hash.resources.write_u64(stamp.resources);
                hash.state.write_u64(stamp.state);
            }
        }
        faces
    }
}

#[derive(Clone, Copy, Default, Eq, PartialEq)]
struct FaceInputs {
    projection: [u32; 20],
    stationary: Option<Stamp>,
    moving: Option<Stamp>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Update {
    Reuse,
    Clear,
    DrawStatic,
    DrawAndSave,
    SaveStatic,
    RestoreStatic,
    Full,
}

impl FaceInputs {
    fn update(self, previous: Option<Self>, force_full: bool) -> Update {
        if force_full {
            return Update::Full;
        }
        if previous == Some(self) {
            return Update::Reuse;
        }
        if self.stationary.is_none() {
            return Update::Clear;
        }
        if let Some(old) = previous
            && old.projection == self.projection
            && old.stationary == self.stationary
        {
            // A static-only face already holds the clean depth in the final array.
            return if old.moving.is_none() {
                Update::SaveStatic
            } else {
                Update::RestoreStatic
            };
        }
        if self.moving.is_some() {
            Update::DrawAndSave
        } else {
            Update::DrawStatic
        }
    }
}

#[derive(Clone, Copy, Eq, PartialEq)]
pub(super) enum Group {
    All,
    Static,
    Moving,
}

struct Face {
    layer: u32,
    target: TextureView,
    clean: Option<Texture>,
    previous: Option<FaceInputs>,
    inputs: FaceInputs,
    update: Update,
}

impl Face {
    fn resident_bytes(&self) -> u32 {
        let size = self.size();
        size.width * size.height * 4 * (1 + u32::from(self.clean.is_some()))
    }

    fn size(&self) -> Extent3d {
        Extent3d {
            depth_or_array_layers: 1,
            ..self.target.texture().size()
        }
    }

    fn copy(&self, encoder: &mut CommandEncoder) {
        // WebGPU permits copying a subset of depth layers, but the entire
        // width and height of each selected layer must be transferred.
        let mut layer = self.target.texture().as_image_copy();
        layer.origin.z = self.layer;
        let clean = self
            .clean
            .as_ref()
            .expect("mixed shadow face")
            .as_image_copy();
        if self.update == Update::RestoreStatic {
            encoder.copy_texture_to_texture(clean, layer, self.size());
        } else {
            encoder.copy_texture_to_texture(layer, clean, self.size());
        }
    }
}

#[derive(PartialEq)]
enum Status {
    Pending,
    Submitted,
}

pub(super) struct LocalShadows {
    pub point: Option<TextureView>,
    pub spot: Option<TextureView>,
    faces: Vec<Face>,
    status: Status,
}

impl LocalShadows {
    pub(super) fn new(device: &Device, layout: ShadowLayout) -> Self {
        let mut faces = Vec::with_capacity(layout.faces as usize);
        let mut array = |label, side, layers| {
            if layers == 0 {
                return None;
            }
            let depth = device.create_texture(&TextureDescriptor {
                label: Some(label),
                size: Extent3d {
                    width: side,
                    height: side,
                    depth_or_array_layers: layers,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: TextureDimension::D2,
                format: DEPTH,
                usage: TextureUsages::RENDER_ATTACHMENT
                    | TextureUsages::TEXTURE_BINDING
                    | TextureUsages::COPY_SRC
                    | TextureUsages::COPY_DST,
                view_formats: &[],
                texture_binding_view_dimension: None,
            });
            for layer in 0..layers {
                let target = depth.create_view(&TextureViewDescriptor {
                    dimension: Some(TextureViewDimension::D2),
                    base_array_layer: layer,
                    array_layer_count: Some(1),
                    ..Default::default()
                });
                faces.push(Face {
                    layer,
                    target,
                    clean: None,
                    previous: None,
                    inputs: FaceInputs::default(),
                    update: Update::Clear,
                });
            }
            Some(depth.create_view(&TextureViewDescriptor {
                dimension: Some(TextureViewDimension::D2Array),
                ..Default::default()
            }))
        };
        let point = array("local point shadows", layout.point_size, layout.point_faces);
        let spot = array(
            "local spot shadows",
            layout.point_size * 2,
            layout.faces - layout.point_faces,
        );
        Self {
            point,
            spot,
            faces,
            status: Status::Pending,
        }
    }

    pub(super) fn prepare(
        &mut self,
        device: &Device,
        view: &PreparedView,
        data: &[u8],
        casters: &mut Casters,
    ) -> Result<(), String> {
        // A skipped surface or failed submission must never publish a cache hit.
        let submitted = self.status == Status::Submitted;
        self.status = Status::Pending;
        for (i, (face, inputs)) in self.faces.iter_mut().zip(casters.collect()).enumerate() {
            let words = block(data, view.face_offset + 256 * i as u32)?;
            face.previous = (submitted && face.update != Update::Full).then_some(face.inputs);
            face.inputs = FaceInputs {
                projection: words[44..64].try_into().unwrap(),
                stationary: inputs.stationary.map(Accumulator::finish),
                moving: inputs.moving.map(Accumulator::finish),
            };
            face.update = face.inputs.update(face.previous, view.force_full);
            let mixed = face.inputs.moving.is_some() && face.inputs.stationary.is_some();
            if mixed && !view.force_full && face.clean.is_none() {
                face.clean = Some(device.create_texture(&TextureDescriptor {
                    label: Some("static local shadow depth"),
                    size: face.size(),
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: TextureDimension::D2,
                    format: DEPTH,
                    usage: TextureUsages::COPY_SRC | TextureUsages::COPY_DST,
                    view_formats: &[],
                    texture_binding_view_dimension: None,
                }));
            } else if (!mixed && face.update != Update::RestoreStatic) || view.force_full {
                face.clean = None;
            }
        }
        Ok(())
    }

    pub(super) fn submitted(&mut self) {
        self.status = Status::Submitted;
    }

    pub(super) fn is_submitted(&self) -> bool {
        self.status == Status::Submitted
    }

    pub(super) fn resident_bytes(&self) -> u32 {
        self.faces.iter().map(Face::resident_bytes).sum()
    }

    pub(super) fn encode(
        &self,
        encoder: &mut CommandEncoder,
        spatial: &Spatial,
        view: &PreparedView,
        draws: &[PreparedDraw],
    ) -> Result<(), String> {
        // A screenshot can replay a submitted view without changing its depth.
        if self.status == Status::Submitted {
            return Ok(());
        }
        for (i, face) in self.faces.iter().enumerate() {
            let draw = |encoder: &mut CommandEncoder, group, load| {
                let mut pass = encoder.begin_render_pass(&RenderPassDescriptor {
                    label: Some(match group {
                        Group::Static => "static local casters",
                        Group::Moving => "moving local casters",
                        Group::All => "local shadow redraw",
                    }),
                    color_attachments: &[],
                    depth_stencil_attachment: Some(depth_attachment(&face.target, load)),
                    ..Default::default()
                });
                pass.set_bind_group(
                    0,
                    &spatial.frame_group,
                    &[view.face_offset + 256 * i as u32],
                );
                spatial.draw_geometry(&mut pass, draws, Phase::Local(1 << (8 + i), group))
            };
            match face.update {
                Update::Reuse => continue,
                Update::Full | Update::Clear => {
                    draw(encoder, Group::All, LoadOp::Clear(1.0))?;
                    continue;
                }
                Update::DrawStatic | Update::DrawAndSave => {
                    draw(encoder, Group::Static, LoadOp::Clear(1.0))?;
                    if face.update == Update::DrawStatic {
                        continue;
                    }
                }
                Update::SaveStatic | Update::RestoreStatic => {}
            }
            face.copy(encoder);
            if face.inputs.moving.is_some() {
                draw(encoder, Group::Moving, LoadOp::Load)?;
            }
        }
        Ok(())
    }

    pub(super) fn stats(&self, draws: &[PreparedDraw]) -> Option<[u32; 17]> {
        if self.status != Status::Submitted {
            return None;
        }
        let mut stats = [0u32; 17];
        stats[0] = self.faces.len() as u32;
        stats[15] = stats[0] * 256;
        for (i, face) in self.faces.iter().enumerate() {
            let bit = 1 << i;
            let bytes = face.size().width * face.size().height * 4;
            stats[13] += face.resident_bytes();
            if face.clean.is_some() {
                stats[16] |= bit;
            }
            if face.update == Update::Reuse {
                stats[1] |= bit;
                continue;
            }
            if matches!(
                face.update,
                Update::DrawStatic | Update::DrawAndSave | Update::Full
            ) && face.inputs.stationary.is_some()
            {
                stats[2] |= bit;
            }
            if face.inputs.moving.is_some() {
                stats[3] |= bit;
            }
            if matches!(
                face.update,
                Update::SaveStatic | Update::DrawAndSave | Update::RestoreStatic
            ) {
                stats[4] |= bit;
                stats[14] += bytes;
            }
            let Some(old) = face.previous else {
                stats[5] |= bit;
                continue;
            };
            if old.projection != face.inputs.projection {
                stats[6] |= bit;
            }
            for (column, before, after) in [
                (7, old.stationary, face.inputs.stationary),
                (8, old.moving, face.inputs.moving),
            ] {
                if before != after {
                    stats[column] |= bit;
                }
                if before
                    .zip(after)
                    .is_some_and(|(a, b)| a.resources != b.resources)
                {
                    stats[9] |= bit;
                }
            }
        }
        for draw in draws {
            let group = usize::from(draw.flags & STATIC == 0);
            let passes = (stats[2 + group] & (draw.flags >> 8)).count_ones();
            stats[10 + group] += passes;
            let triangles = (draw.index_count / 3)
                .saturating_mul(draw.count)
                .saturating_mul(passes);
            stats[12] = stats[12].saturating_add(triangles);
        }
        Some(stats)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_proven_constant_coverage_can_skip_the_custom_depth_program() {
        let mut material = [0u32; 64];
        material[40] = 7;
        assert_eq!(depth_program(&material), 7);
        material[43] = CAMERA_INDEPENDENT;
        assert_eq!(depth_program(&material), 7);
        material[43] = CONSTANT_COVERAGE;
        assert_eq!(depth_program(&material), 0);
        material[7] = 0.5f32.to_bits();
        assert_eq!(depth_program(&material), 7);
    }

    #[test]
    fn a_point_projection_needs_all_six_faces_from_one_light_and_layer() {
        let layout = ShadowLayout {
            destination: 0,
            camera: 8,
            generation: 1,
            point_size: 256,
            point_faces: 6,
            faces: 7,
        };
        let mut rows = [[0u32; 64]; 7];
        for (i, row) in rows.iter_mut().enumerate() {
            row[56] = 1f32.to_bits();
            row[57] = 0.1f32.to_bits();
            row[58] = 6f32.to_bits();
            row[60] = if i == 6 { 13 } else { 9 };
            row[62] = i as u32;
        }
        let valid = |rows: &[[u32; 64]]| layout.validate(bytemuck::cast_slice(rows), 0).is_ok();
        assert!(valid(&rows));
        assert!(!valid(&rows[..6]));
        rows[3][63] = 4;
        assert!(!valid(&rows));
        rows[3][63] = 0;
        rows[5][60] = 10;
        assert!(!valid(&rows));
        rows[5][60] = 9;
        rows[6][57] = 6f32.to_bits();
        assert!(!valid(&rows));
        rows[6][57] = 0.1f32.to_bits();
        rows[6][62] = 0;
        assert!(!valid(&rows));
    }

    #[test]
    fn a_door_leaving_a_face_restores_the_wall_without_drawing_it_again() {
        let wall = FaceInputs {
            stationary: Some(Stamp {
                state: 1,
                resources: 2,
            }),
            ..Default::default()
        };
        let door = FaceInputs {
            moving: Some(Stamp {
                state: 3,
                resources: 4,
            }),
            ..wall
        };
        let mut open = door;
        open.moving.as_mut().unwrap().state = 5;
        assert_eq!(wall.update(None, false), Update::DrawStatic);
        assert_eq!(door.update(Some(wall), false), Update::SaveStatic);
        assert_eq!(door.update(Some(door), false), Update::Reuse);
        assert_eq!(open.update(Some(door), false), Update::RestoreStatic);
        assert_eq!(wall.update(Some(open), false), Update::RestoreStatic);
        assert_eq!(
            FaceInputs::default().update(Some(wall), false),
            Update::Clear
        );
        assert_eq!(door.update(Some(door), true), Update::Full);
        let mut moved = door;
        moved.projection[0] = 1;
        assert_eq!(moved.update(Some(door), false), Update::DrawAndSave);
        let mut replaced = door;
        replaced.stationary.as_mut().unwrap().resources = 8;
        assert_eq!(replaced.update(Some(door), false), Update::DrawAndSave);
    }
}
