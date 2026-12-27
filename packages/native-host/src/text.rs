//! Pure-Rust native typography engine (`cosmic-text` + `swash` + `wuff`).
//!
//! Discovers OS system fonts (including CJK fallback such as PingFang SC / Hiragino / Arial),
//! decodes game `.woff2`/`.woff`/`.ttf`/`.otf` fonts, measures real shaped advances/metrics,
//! and rasterizes crisp antialiased glyphs (with optional circular outline dilation) into a
//! shelf-packed 2048x2048 GPU glyph atlas (`GLYPH_ATLAS_TEX_ID = 1`).

use std::collections::HashMap;

use cosmic_text::{
    Attrs, Buffer, Family, FontSystem, Metrics, Shaping, Style as FontStyle, SwashCache,
    SwashContent, Weight, Wrap, fontdb,
};

use crate::gpu::{GLYPH_ATLAS_SIZE, GLYPH_ATLAS_TEX_ID, GpuState};

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct GlyphCacheKey {
    family: String,
    weight: u16,
    italic: bool,
    size_q4: u32,
    outline_q4: u32,
    text: String,
}

#[derive(Clone, Copy, Debug)]
pub struct AtlasGlyph {
    pub u0: f32,
    pub v0: f32,
    pub u1: f32,
    pub v1: f32,
    /// Horizontal offset in pixels from pen x to glyph left edge.
    pub left: f32,
    /// Vertical offset in pixels upward from baseline to glyph top edge.
    pub top: f32,
    pub width: f32,
    pub height: f32,
}

impl AtlasGlyph {
    pub const EMPTY: Self = Self {
        u0: 0.0,
        v0: 0.0,
        u1: 0.0,
        v1: 0.0,
        left: 0.0,
        top: 0.0,
        width: 0.0,
        height: 0.0,
    };

    pub fn to_array(self) -> [f32; 8] {
        [
            self.u0,
            self.v0,
            self.u1,
            self.v1,
            self.left,
            self.top,
            self.width,
            self.height,
        ]
    }
}

struct ShelfPacker {
    width: u32,
    height: u32,
    cursor_x: u32,
    cursor_y: u32,
    row_height: u32,
}

impl ShelfPacker {
    fn new(width: u32, height: u32) -> Self {
        Self {
            width,
            height,
            cursor_x: 1,
            cursor_y: 1,
            row_height: 0,
        }
    }

    fn reset(&mut self) {
        self.cursor_x = 1;
        self.cursor_y = 1;
        self.row_height = 0;
    }

    /// Allocates a `(w, h)` rectangle with 1px gutter on right/bottom to prevent bilinear bleed.
    fn allocate(&mut self, w: u32, h: u32) -> Option<(u32, u32)> {
        if w == 0 || h == 0 || w + 2 > self.width || h + 2 > self.height {
            return None;
        }
        if self.cursor_x + w + 1 > self.width {
            self.cursor_x = 1;
            self.cursor_y += self.row_height + 1;
            self.row_height = 0;
        }
        if self.cursor_y + h + 1 > self.height {
            return None;
        }
        let x = self.cursor_x;
        let y = self.cursor_y;
        self.cursor_x += w + 1;
        self.row_height = self.row_height.max(h);
        Some((x, y))
    }
}

struct FontAlias {
    family: String,
    faces: Vec<fontdb::ID>,
    fixed_weight: Option<Weight>,
}

fn family_names(requested: &str) -> impl Iterator<Item = &str> {
    requested
        .split(',')
        .map(|part| part.trim().trim_matches('"').trim_matches('\''))
        .filter(|name| !name.is_empty())
}

pub struct TextEngine {
    font_system: FontSystem,
    swash_cache: SwashCache,
    family_aliases: HashMap<String, FontAlias>,
    packer: ShelfPacker,
    cache: HashMap<GlyphCacheKey, AtlasGlyph>,
    atlas_generation: u32,
}

impl TextEngine {
    pub fn new() -> Self {
        let font_system = FontSystem::new();
        // Ensure a reliable CJK-capable sans fallback is discovered on macOS/Windows/Linux.
        let _ = font_system.db().faces().count();
        Self {
            font_system,
            swash_cache: SwashCache::new(),
            family_aliases: HashMap::new(),
            packer: ShelfPacker::new(GLYPH_ATLAS_SIZE, GLYPH_ATLAS_SIZE),
            cache: HashMap::new(),
            atlas_generation: 1,
        }
    }

    /// Decompresses WOFF2/WOFF if needed and registers the font data in `FontSystem`.
    /// Returns the resolved family name registered under `alias`.
    pub fn load_font(&mut self, alias: &str, raw_bytes: &[u8]) -> Result<String, String> {
        let ttf_bytes = if raw_bytes.len() >= 4 && &raw_bytes[0..4] == b"wOF2" {
            wuff::decompress_woff2(raw_bytes)
                .map_err(|e| format!("WOFF2 decompress failed for '{alias}': {e:?}"))?
        } else if raw_bytes.len() >= 4 && &raw_bytes[0..4] == b"wOFF" {
            wuff::decompress_woff1(raw_bytes)
                .map_err(|e| format!("WOFF1 decompress failed for '{alias}': {e:?}"))?
        } else {
            raw_bytes.to_vec()
        };

        // Parse before touching the live database so a bad reload preserves the current face.
        let mut incoming = fontdb::Database::new();
        incoming.load_font_data(ttf_bytes);
        let face = incoming
            .faces()
            .next()
            .ok_or_else(|| format!("font '{alias}' contained no readable font faces"))?;
        let (family, language) = face
            .families
            .iter()
            .find(|(name, _)| !name.trim().is_empty())
            .ok_or_else(|| format!("font '{alias}' has no family name"))?;

        let previous = self.family_aliases.remove(alias);
        let cached = self.cache.len();
        self.cache.retain(|key, _| {
            !family_names(&key.family).any(|name| {
                name == alias
                    || family.eq_ignore_ascii_case(name)
                    || previous
                        .as_ref()
                        .is_some_and(|old| old.family.eq_ignore_ascii_case(name))
            })
        });
        if self.cache.len() != cached {
            self.atlas_generation = self.atlas_generation.wrapping_add(1);
        }
        if let Some(old) = previous {
            // Drop cosmic-text's cached fonts along with the replaced database entries.
            let mut db = std::mem::take(self.font_system.db_mut());
            for id in old.faces {
                db.remove_face(id);
            }
            self.font_system =
                FontSystem::new_with_locale_and_db(self.font_system.locale().into(), db);
        }

        let db = self.font_system.db_mut();
        let mut faces = Vec::with_capacity(incoming.len());
        for mut info in incoming.faces().cloned() {
            // Select the file by its alias even if another face has the same name and weight.
            if !alias.is_empty() {
                info.families.push((alias.to_owned(), *language));
            }
            faces.push(db.push_face_info(info));
        }
        if !alias.is_empty() {
            // A file alias selects that face, even when the UI requests "normal" for an
            // extra-bold file. cosmic-text otherwise falls back to a matching system weight.
            let fixed_weight = match faces.as_slice() {
                [id] => self
                    .font_system
                    .get_font(*id, face.weight)
                    .filter(|font| {
                        font.as_swash()
                            .variations()
                            .find_by_tag(u32::from_be_bytes(*b"wght"))
                            .is_none()
                    })
                    .map(|_| face.weight),
                _ => None,
            };
            self.family_aliases.insert(
                alias.to_string(),
                FontAlias {
                    family: family.clone(),
                    faces,
                    fixed_weight,
                },
            );
        }
        Ok(family.clone())
    }

    fn build_attrs<'a>(&'a self, requested: &'a str, weight: u16, italic: bool) -> Attrs<'a> {
        let mut attrs = Attrs::new().weight(Weight(weight.clamp(100, 900)));
        if italic {
            attrs = attrs.style(FontStyle::Italic);
        }
        for trimmed in family_names(requested) {
            if let Some(mapped) = self.family_aliases.get(trimmed) {
                if let Some(weight) = mapped.fixed_weight {
                    attrs = attrs.weight(weight);
                }
                return attrs.family(Family::Name(trimmed));
            }
            let family = match trimmed.to_ascii_lowercase().as_str() {
                "sans-serif" | "system-ui" | "-apple-system" | "blinkmacsystemfont"
                | "ui-sans-serif" => Family::SansSerif,
                "serif" | "ui-serif" => Family::Serif,
                "monospace" | "ui-monospace" => Family::Monospace,
                "cursive" => Family::Cursive,
                "fantasy" => Family::Fantasy,
                _ => {
                    // Use exact family name if installed in fontdb.
                    let exists = self.font_system.db().faces().any(|f| {
                        f.families
                            .iter()
                            .any(|(name, _)| name.eq_ignore_ascii_case(trimmed))
                    });
                    if !exists {
                        continue;
                    }
                    Family::Name(trimmed)
                }
            };
            return attrs.family(family);
        }
        attrs
    }

    /// Measures shaped text advance width, ascent, and descent in pixels at `size_px`.
    pub fn measure(
        &mut self,
        family: &str,
        weight: u16,
        italic: bool,
        size_px: f32,
        text: &str,
    ) -> [f32; 3] {
        let size = size_px.max(1.0);
        let line_height = (size * 1.25).max(1.0);
        let mut buffer = Buffer::new(&mut self.font_system, Metrics::new(size, line_height));
        buffer.set_wrap(Wrap::None);
        buffer.set_size(None, None);
        let attrs = self.build_attrs(family, weight, italic);
        buffer.set_text(text, &attrs, Shaping::Advanced, None);
        buffer.shape_until_scroll(&mut self.font_system, false);

        let mut advance = 0.0f32;
        let mut ascent = size * 0.85;
        let mut descent = size * 0.2;
        if let Some(run) = buffer.layout_runs().next() {
            advance = run.line_w;
            if let Some(first) = run.glyphs.first() {
                if let Some(font) = self.font_system.get_font(first.font_id, first.font_weight) {
                    let face = font.as_swash();
                    let m = face.metrics(&[]);
                    if m.units_per_em > 0 {
                        let scale = size / f32::from(m.units_per_em);
                        ascent = m.ascent * scale;
                        descent = m.descent.abs() * scale;
                    }
                }
            }
        }
        [advance, ascent, descent]
    }

    pub fn atlas_generation(&self) -> u32 {
        self.atlas_generation
    }

    /// Rasterizes `text` (typically a single grapheme cluster) at `size_px` with optional
    /// circular outline dilation `outline_px`, packs it into the GPU glyph atlas (`tex_id = 1`),
    /// and returns `[u0, v0, u1, v1, left_px, top_px, width_px, height_px]`.
    pub fn raster_glyph(
        &mut self,
        gpu: &mut GpuState,
        family: &str,
        weight: u16,
        italic: bool,
        size_px: f32,
        outline_px: f32,
        text: &str,
    ) -> Result<AtlasGlyph, String> {
        if text.is_empty() || text.chars().all(|c| c.is_whitespace()) {
            return Ok(AtlasGlyph::EMPTY);
        }
        let size = size_px.clamp(1.0, 256.0);
        let outline = outline_px.clamp(0.0, 32.0);
        let key = GlyphCacheKey {
            family: family.to_string(),
            weight: weight.clamp(100, 900),
            italic,
            size_q4: (size * 4.0).round() as u32,
            outline_q4: (outline * 4.0).round() as u32,
            text: text.to_string(),
        };
        if let Some(&cached) = self.cache.get(&key) {
            return Ok(cached);
        }

        let line_height = (size * 1.25).max(1.0);
        let mut buffer = Buffer::new(&mut self.font_system, Metrics::new(size, line_height));
        buffer.set_wrap(Wrap::None);
        buffer.set_size(None, None);
        let attrs = self.build_attrs(family, weight, italic);
        buffer.set_text(text, &attrs, Shaping::Advanced, None);
        buffer.shape_until_scroll(&mut self.font_system, false);

        // Collect rasterized swash images for all physical glyphs in the grapheme cluster.
        struct PlacedImage {
            x: i32,
            y: i32,
            w: u32,
            h: u32,
            is_color: bool,
            data: Vec<u8>,
        }

        let mut parts: Vec<PlacedImage> = Vec::new();
        let mut min_x = i32::MAX;
        let mut min_y = i32::MAX;
        let mut max_x = i32::MIN;
        let mut max_y = i32::MIN;

        if let Some(run) = buffer.layout_runs().next() {
            for glyph in run.glyphs {
                let physical = glyph.physical((0.0, 0.0), 1.0);
                let Some(img) = self
                    .swash_cache
                    .get_image_uncached(&mut self.font_system, physical.cache_key)
                else {
                    continue;
                };
                if img.placement.width == 0 || img.placement.height == 0 {
                    continue;
                }
                let gx = physical.x + img.placement.left;
                // Baseline is y = 0; placement.top is distance UP from baseline, so top edge is -placement.top.
                let gy = physical.y - img.placement.top;
                let gw = img.placement.width;
                let gh = img.placement.height;
                min_x = min_x.min(gx);
                min_y = min_y.min(gy);
                max_x = max_x.max(gx + gw as i32);
                max_y = max_y.max(gy + gh as i32);
                parts.push(PlacedImage {
                    x: gx,
                    y: gy,
                    w: gw,
                    h: gh,
                    is_color: matches!(img.content, SwashContent::Color),
                    data: img.data,
                });
            }
        }

        if parts.is_empty() || min_x >= max_x || min_y >= max_y {
            self.cache.insert(key, AtlasGlyph::EMPTY);
            return Ok(AtlasGlyph::EMPTY);
        }

        let pad = outline.ceil() as i32;
        let out_min_x = min_x - pad;
        let out_min_y = min_y - pad;
        let out_w = (max_x - min_x + pad * 2) as u32;
        let out_h = (max_y - min_y + pad * 2) as u32;

        let rgba = if outline > 0.0 {
            // Composite alpha mask, then apply circular Euclidean dilation for crisp rounded outlines.
            let mut mask = vec![0u8; (out_w * out_h) as usize];
            for part in &parts {
                let ox = (part.x - out_min_x) as u32;
                let oy = (part.y - out_min_y) as u32;
                for py in 0..part.h {
                    for px in 0..part.w {
                        let a = if part.is_color {
                            part.data[((py * part.w + px) * 4 + 3) as usize]
                        } else {
                            part.data[(py * part.w + px) as usize]
                        };
                        let dst = &mut mask[((oy + py) * out_w + (ox + px)) as usize];
                        if a > *dst {
                            *dst = a;
                        }
                    }
                }
            }
            let dilated = dilate_alpha_circle(&mask, out_w, out_h, outline);
            let mut out = vec![0u8; (out_w * out_h * 4) as usize];
            for (i, &a) in dilated.iter().enumerate() {
                let o = i * 4;
                out[o] = a;
                out[o + 1] = a;
                out[o + 2] = a;
                out[o + 3] = a;
            }
            out
        } else {
            let mut out = vec![0u8; (out_w * out_h * 4) as usize];
            for part in &parts {
                let ox = (part.x - out_min_x) as u32;
                let oy = (part.y - out_min_y) as u32;
                for py in 0..part.h {
                    for px in 0..part.w {
                        let dst_i = (((oy + py) * out_w + (ox + px)) * 4) as usize;
                        if part.is_color {
                            let si = ((py * part.w + px) * 4) as usize;
                            let a = part.data[si + 3] as u32;
                            out[dst_i] = ((part.data[si] as u32 * a + 127) / 255) as u8;
                            out[dst_i + 1] = ((part.data[si + 1] as u32 * a + 127) / 255) as u8;
                            out[dst_i + 2] = ((part.data[si + 2] as u32 * a + 127) / 255) as u8;
                            out[dst_i + 3] = a as u8;
                        } else {
                            let a = part.data[(py * part.w + px) as usize];
                            if a > out[dst_i + 3] {
                                out[dst_i] = a;
                                out[dst_i + 1] = a;
                                out[dst_i + 2] = a;
                                out[dst_i + 3] = a;
                            }
                        }
                    }
                }
            }
            out
        };

        let (ax, ay) = match self.packer.allocate(out_w, out_h) {
            Some(pos) => pos,
            None => {
                // Atlas full: reset packer and clear cache cleanly.
                self.packer.reset();
                self.cache.clear();
                self.atlas_generation = self.atlas_generation.wrapping_add(1);
                gpu.clear_glyph_atlas()?;
                self.packer.allocate(out_w, out_h).ok_or_else(|| {
                    format!("glyph {out_w}x{out_h} exceeds glyph atlas size {GLYPH_ATLAS_SIZE}")
                })?
            }
        };

        gpu.update_texture_region(GLYPH_ATLAS_TEX_ID, ax, ay, out_w, out_h, &rgba)?;

        let inv = 1.0 / (GLYPH_ATLAS_SIZE as f32);
        let entry = AtlasGlyph {
            u0: (ax as f32) * inv,
            v0: (ay as f32) * inv,
            u1: ((ax + out_w) as f32) * inv,
            v1: ((ay + out_h) as f32) * inv,
            left: out_min_x as f32,
            top: -out_min_y as f32,
            width: out_w as f32,
            height: out_h as f32,
        };
        self.cache.insert(key, entry);
        Ok(entry)
    }
}

/// Circular Euclidean alpha dilation with smooth sub-pixel antialiased outer fringe.
fn dilate_alpha_circle(src: &[u8], w: u32, h: u32, radius: f32) -> Vec<u8> {
    let r_ceil = radius.ceil() as i32;
    let r_plus = radius + 0.5;
    let mut offsets: Vec<(i32, i32, f32)> = Vec::new();
    for dy in -r_ceil..=r_ceil {
        for dx in -r_ceil..=r_ceil {
            let d = ((dx * dx + dy * dy) as f32).sqrt();
            if d <= r_plus {
                let cov = (r_plus - d).clamp(0.0, 1.0);
                offsets.push((dx, dy, cov));
            }
        }
    }
    let iw = w as i32;
    let ih = h as i32;
    let mut dst = vec![0u8; (w * h) as usize];
    for y in 0..ih {
        for x in 0..iw {
            let mut best = 0.0f32;
            for &(dx, dy, cov) in &offsets {
                let sx = x + dx;
                let sy = y + dy;
                if sx < 0 || sy < 0 || sx >= iw || sy >= ih {
                    continue;
                }
                let a = src[(sy * iw + sx) as usize] as f32 * cov;
                if a > best {
                    best = a;
                    if best >= 254.5 {
                        break;
                    }
                }
            }
            dst[(y * iw + x) as usize] = best.round().clamp(0.0, 255.0) as u8;
        }
    }
    dst
}

#[cfg(test)]
mod tests {
    use super::*;
    use cosmic_text::skrifa::{FontRef, Tag, raw::TableProvider};

    const FONT: &[u8] = include_bytes!("../../tools/media/tests/fixtures/zcool-kuaile-subset.ttf");

    fn table_offset(font: &FontRef<'_>, tag: &[u8; 4]) -> usize {
        font.table_directory()
            .table_records()
            .iter()
            .find(|record| record.tag() == Tag::new(tag))
            .unwrap()
            .offset() as usize
    }

    #[test]
    fn measures_latin_and_cjk_with_positive_advances() {
        let mut engine = TextEngine::new();
        let [adv_en, asc_en, desc_en] = engine.measure("sans-serif", 400, false, 24.0, "Hello");
        assert!(
            adv_en > 20.0,
            "expected positive Latin advance, got {adv_en}"
        );
        assert!(asc_en > 0.0 && desc_en >= 0.0);

        let [adv_zh, _, _] = engine.measure("sans-serif", 400, false, 24.0, "蛋爆");
        assert!(adv_zh > 24.0, "expected positive CJK advance, got {adv_zh}");
    }

    #[test]
    fn a_static_font_alias_uses_the_loaded_face_at_normal_css_weight() {
        let mut engine = TextEngine::new();
        let font = FontRef::new(FONT).unwrap();
        let mut bold = FONT.to_vec();
        let weight = font.os2().unwrap().shape().us_weight_class_byte_range();
        bold[table_offset(&font, b"OS/2")..][weight].copy_from_slice(&800u16.to_be_bytes());
        engine.load_font("engine-font-1", &bold).unwrap();
        let family = r#""engine-font-1", system-ui"#;
        let [advance, _, _] = engine.measure(family, 400, false, 100.0, "Title");
        let [extra_bold, _, _] = engine.measure(family, 800, false, 100.0, "Title");
        assert!(advance > 0.0);
        assert!(
            (advance - extra_bold).abs() < 0.01,
            "{advance} != {extra_bold}"
        );
    }

    #[test]
    fn replacing_an_alias_selects_the_new_face_even_with_identical_family_and_weight() {
        let mut engine = TextEngine::new();
        let width =
            |engine: &mut TextEngine, family| engine.measure(family, 400, false, 100.0, "Label")[0];
        engine.load_font("title", FONT).unwrap();
        engine.load_font("label", FONT).unwrap();
        let original = width(&mut engine, "title");

        let font = FontRef::new(FONT).unwrap();
        // Halve the advances without changing the family or weight.
        let mut replacement = FONT.to_vec();
        let head = font.head().unwrap();
        replacement[table_offset(&font, b"head")..][head.shape().units_per_em_byte_range()]
            .copy_from_slice(&(2 * head.units_per_em()).to_be_bytes());
        engine.load_font("title", &replacement).unwrap();
        assert!((width(&mut engine, "'title', sans-serif") * 2.0 - original).abs() < 0.01);
        assert_eq!(width(&mut engine, "label"), original);
        // A readable face can still contain only zero-length names.
        let mut unnamed = FONT.to_vec();
        let names = font.name().unwrap();
        let records =
            &mut unnamed[table_offset(&font, b"name")..][names.shape().name_record_byte_range()];
        for record in records.as_chunks_mut::<12>().0 {
            record[8..10].fill(0);
        }
        assert!(engine.load_font("title", &unnamed).is_err());
        assert!((width(&mut engine, "title") * 2.0 - original).abs() < 0.01);
    }

    #[test]
    fn dilate_alpha_expands_center_pixel() {
        let mut src = vec![0u8; 9 * 9];
        src[4 * 9 + 4] = 255;
        let out = dilate_alpha_circle(&src, 9, 9, 2.0);
        assert_eq!(out[4 * 9 + 4], 255);
        assert!(out[4 * 9 + 6] > 100);
        assert_eq!(out[0], 0);
    }
}
