//! Pure-Rust native typography engine (`cosmic-text` + `swash` + `wuff`).
//!
//! Discovers OS system fonts (including CJK fallback such as PingFang SC / Hiragino / Arial),
//! decodes game `.woff2`/`.woff`/`.ttf`/`.otf` fonts, measures real shaped advances/metrics,
//! and rasterizes crisp antialiased glyphs (with optional circular outline dilation) into a
//! shelf-packed 2048x2048 GPU glyph atlas (`GLYPH_ATLAS_TEX_ID = 1`).

use std::{collections::HashMap, sync::Arc};

use cosmic_text::{
    Attrs, AttrsOwned, Buffer, Fallback, Family, Font, FontMatchAttrs, FontSystem, Metrics,
    PlatformFallback, Shaping, Style as FontStyle, SwashCache, SwashContent, Weight, Wrap, fontdb,
};
use unicode_script::{Script, UnicodeScript};
use unicode_segmentation::UnicodeSegmentation;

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

struct MatchedFace {
    attrs: AttrsOwned,
    font: Arc<Font>,
}

impl MatchedFace {
    fn query(system: &mut FontSystem, attrs: Attrs<'_>) -> Option<Self> {
        let db = system.db();
        let name = installed_family(db, db.family_name(&attrs.family))?;
        let attrs = attrs.family(Family::Name(name));
        let id = db.query(&fontdb::Query {
            families: &[attrs.family],
            weight: attrs.weight,
            stretch: attrs.stretch,
            style: attrs.style,
        })?;
        let weight = db.face(id)?.weight;
        let mut attrs = AttrsOwned::new(&attrs);
        let font = system.get_font(id, weight)?;
        attrs.weight = match weight_axis(&font) {
            Some(axis) => {
                Weight(f32::from(attrs.weight.0).clamp(axis.min_value(), axis.max_value()) as u16)
            }
            None => weight,
        };
        Some(Self { attrs, font })
    }
}

fn installed_family<'a>(db: &'a fontdb::Database, name: &str) -> Option<&'a str> {
    // fontdb needs the installed spelling. File aliases can differ only by case.
    let mut fallback = None;
    for (family, _) in db.faces().flat_map(|face| &face.families) {
        if family == name {
            return Some(family);
        }
        if family.eq_ignore_ascii_case(name) {
            fallback = Some(family.as_str());
        }
    }
    fallback
}

fn uses_han_font(ch: char) -> bool {
    use swash::text::{Block, Codepoint};
    match UnicodeScript::script(&ch) {
        Script::Han => true,
        Script::Common => {
            matches!(
                ch.block(),
                Block::CJKSymbolsandPunctuation | Block::HalfwidthandFullwidthForms
            ) && !ch.is_emoji()
        }
        _ => false,
    }
}

// PlatformFallback keys Han fonts by language for Japanese and Korean, and
// by region for Chinese. Hosts can include both a script and a region.
fn han_locale(locale: &str) -> &str {
    let mut tags = locale.split('-');
    match tags.next() {
        Some("ja") => "ja",
        Some("ko") => "ko",
        Some("zh") => match (tags.next(), tags.next()) {
            (Some("HK" | "MO"), _) | (Some("Hant"), Some("HK" | "MO")) => "zh-HK",
            (Some("TW" | "Hant"), _) => "zh-TW",
            _ => locale,
        },
        _ => locale,
    }
}

fn weight_axis(font: &Font) -> Option<swash::Variation<'_>> {
    font.as_swash()
        .variations()
        .find_by_tag(u32::from_be_bytes(*b"wght"))
}

fn family_names(requested: &str) -> impl Iterator<Item = &str> {
    requested
        .split(',')
        .map(|part| part.trim().trim_matches('"').trim_matches('\''))
        .filter(|name| !name.is_empty())
}

fn generic_family(name: &str) -> Option<Family<'static>> {
    match name.to_ascii_lowercase().as_str() {
        "sans-serif" | "system-ui" | "-apple-system" | "blinkmacsystemfont" | "ui-sans-serif" => {
            Some(Family::SansSerif)
        }
        "serif" | "ui-serif" => Some(Family::Serif),
        "monospace" | "ui-monospace" => Some(Family::Monospace),
        "cursive" => Some(Family::Cursive),
        "fantasy" => Some(Family::Fantasy),
        _ => None,
    }
}

pub struct TextEngine {
    font_system: FontSystem,
    swash_cache: SwashCache,
    family_aliases: HashMap<String, FontAlias>,
    han_faces: HashMap<FontMatchAttrs, Option<MatchedFace>>,
    packer: ShelfPacker,
    cache: HashMap<GlyphCacheKey, AtlasGlyph>,
    atlas_generation: u32,
}

impl TextEngine {
    pub fn new() -> Self {
        Self {
            font_system: FontSystem::new(),
            swash_cache: SwashCache::new(),
            family_aliases: HashMap::new(),
            han_faces: HashMap::new(),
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

        self.han_faces.clear();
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
                    .filter(|font| weight_axis(font).is_none())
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

    fn primary_attrs<'a>(&'a self, requested: &'a str, mut attrs: Attrs<'a>) -> Attrs<'a> {
        for trimmed in family_names(requested) {
            if let Some(mapped) = self.family_aliases.get(trimmed) {
                if let Some(weight) = mapped.fixed_weight {
                    attrs = attrs.weight(weight);
                }
                return attrs.family(Family::Name(trimmed));
            }
            if let Some(family) = generic_family(trimmed) {
                return attrs.family(family);
            }
            if let Some(name) = installed_family(self.font_system.db(), trimmed) {
                return attrs.family(Family::Name(name));
            }
        }
        attrs
    }

    fn han_attrs(&mut self, requested: &str, attrs: &Attrs, ch: char) -> Option<AttrsOwned> {
        // Bound cached hits and misses for dynamic family names, as FontSystem does.
        const MAX_FACE_MATCHES: usize = 256;
        // cosmic-text's script fallbacks require the exact weight. Match the platform
        // family through fontdb instead, so a 700 request can use a 600 static face.
        let locale = han_locale(self.font_system.locale());
        let platform = PlatformFallback.script_fallback(Script::Han, locale).iter();
        // PingFang is a downloadable asset on some Macs. Keep a local Chinese
        // sans family ahead of the shaper's per-character, cross-script fallback.
        #[cfg(target_os = "macos")]
        let platform = platform.chain(match locale {
            "ja" | "ko" => &[][..],
            "zh-TW" | "zh-HK" => &["Hiragino Sans CNS", "Heiti TC"],
            _ => &["Hiragino Sans GB", "Heiti SC"],
        });
        let mut platform = platform.copied().map(Family::Name);
        let mut select = |family| {
            if self.han_faces.len() >= MAX_FACE_MATCHES {
                self.han_faces.clear();
            }
            let candidate = attrs.clone().family(family);
            let face = self
                .han_faces
                .entry((&candidate).into())
                .or_insert_with(|| MatchedFace::query(&mut self.font_system, candidate))
                .as_ref()?;
            (face.font.as_swash().charmap().map(ch) != 0).then(|| face.attrs.clone())
        };
        for name in family_names(requested) {
            let family = if self.family_aliases.contains_key(name) {
                Family::Name(name)
            } else {
                generic_family(name).unwrap_or(Family::Name(name))
            };
            if let Some(face) = select(family) {
                return Some(face);
            }
            if family == Family::SansSerif
                && let Some(face) = platform.find_map(&mut select)
            {
                return Some(face);
            }
        }
        // A stack of named fonts can also omit the generic family entirely.
        platform.find_map(select)
    }

    fn shape(&mut self, family: &str, weight: u16, italic: bool, size: f32, text: &str) -> Buffer {
        let mut attrs = Attrs::new().weight(Weight(weight.clamp(100, 900)));
        if italic {
            attrs = attrs.style(FontStyle::Italic);
        }
        let mut buffer = Buffer::new_empty(Metrics::new(size, size * 1.25));
        buffer.set_wrap(Wrap::None);
        buffer.set_text(
            text,
            &self.primary_attrs(family, attrs.clone()),
            Shaping::Advanced,
            None,
        );
        for line in &mut buffer.lines {
            if line.text().is_ascii() {
                continue;
            }
            let mut spans = line.attrs_list().clone();
            for (start, cluster) in line.text().grapheme_indices(true) {
                let Some(ch) = cluster.chars().next().filter(|&ch| uses_han_font(ch)) else {
                    continue;
                };
                if let Some(face) = self.han_attrs(family, &attrs, ch) {
                    spans.add_span(start..start + cluster.len(), &face.as_attrs());
                }
            }
            line.set_attrs_list(spans);
        }
        buffer.shape_until_scroll(&mut self.font_system, false);
        buffer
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
        let buffer = self.shape(family, weight, italic, size, text);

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

        let buffer = self.shape(family, weight, italic, size, text);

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

    fn narrow_font() -> Vec<u8> {
        let font = FontRef::new(FONT).unwrap();
        let mut bytes = FONT.to_vec();
        let head = font.head().unwrap();
        bytes[table_offset(&font, b"head")..][head.shape().units_per_em_byte_range()]
            .copy_from_slice(&(2 * head.units_per_em()).to_be_bytes());
        bytes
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

    #[cfg(target_os = "macos")]
    fn glyph_masks(engine: &mut TextEngine, family: &str, text: &str, weight: u16) -> Vec<Vec<u8>> {
        let buffer = engine.shape(family, weight, false, 48.0, text);
        buffer
            .layout_runs()
            .next()
            .unwrap()
            .glyphs
            .iter()
            .map(|glyph| {
                // Compare each mask at the same subpixel origin, even after a fractional advance.
                let physical = glyph.physical((-glyph.x, 0.0), 1.0);
                engine
                    .swash_cache
                    .get_image_uncached(&mut engine.font_system, physical.cache_key)
                    .unwrap()
                    .data
            })
            .collect()
    }

    #[cfg(target_os = "macos")]
    fn installed_sans(engine: &TextEngine, families: &[&'static str]) -> &'static str {
        families
            .iter()
            .copied()
            .find(|name| installed_family(engine.font_system.db(), name).is_some())
            .unwrap_or_else(|| panic!("expected a system sans face from {families:?}"))
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn bold_system_han_uses_the_nearest_local_sans_face() {
        let mut engine = TextEngine::new();
        let db = std::mem::take(engine.font_system.db_mut());
        engine.font_system = FontSystem::new_with_locale_and_db("zh-CN".into(), db);
        let reference = installed_sans(&engine, &["PingFang SC", "Hiragino Sans GB"]);
        let system = r#"system-ui, -apple-system, "PingFang SC", sans-serif"#;
        for sample in ["雾", "松", "雾松湖", "继续游戏", "存档管理", "雾，松。"] {
            let expected = engine.measure(reference, 600, false, 48.0, sample);
            assert_eq!(
                engine.measure(system, 700, false, 48.0, sample),
                expected,
                "{sample} ({reference})"
            );
            assert!(
                glyph_masks(&mut engine, system, sample, 700)
                    == glyph_masks(&mut engine, reference, sample, 600),
                "{sample} ({reference})"
            );
        }
        assert!(
            glyph_masks(&mut engine, "Helvetica", "雾松", 700)
                == glyph_masks(&mut engine, reference, "雾松", 600)
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_han_stays_in_a_regional_sans_family_without_pingfang() {
        let mut engine = TextEngine::new();
        let mut db = std::mem::take(engine.font_system.db_mut());
        let optional: Vec<_> = db
            .faces()
            .filter(|face| {
                face.families
                    .iter()
                    .any(|(name, _)| name.starts_with("PingFang") || name == "Hiragino Sans CNS")
            })
            .map(|face| face.id)
            .collect();
        for id in optional {
            db.remove_face(id);
        }
        for (locale, family, weight) in [
            ("zh-CN", "Hiragino Sans GB", 600),
            ("zh-Hant-TW", "Heiti TC", 400),
        ] {
            engine.font_system = FontSystem::new_with_locale_and_db(locale.into(), db.clone());
            let expected = engine
                .font_system
                .db()
                .query(&fontdb::Query {
                    families: &[Family::Name(family)],
                    weight: Weight(weight),
                    ..Default::default()
                })
                .unwrap();
            let sample = "雾松湖，继续游戏。存档管理";
            let buffer = engine.shape("system-ui", 700, false, 48.0, sample);
            let run = buffer.layout_runs().next().unwrap();
            assert_eq!(run.glyphs.len(), sample.chars().count());
            for glyph in run.glyphs {
                assert_ne!(glyph.glyph_id, 0);
                assert_eq!(glyph.font_id, expected, "{locale}: expected {family}");
            }
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn system_han_keeps_the_locale_and_respects_explicit_faces() {
        let mut engine = TextEngine::new();
        let simplified = installed_sans(&engine, &["PingFang SC", "Hiragino Sans GB"]);
        let traditional = installed_sans(&engine, &["Hiragino Sans CNS", "Heiti TC"]);
        for (locale, family) in [
            ("ja-JP", "Hiragino Sans"),
            ("ko-KR", "Apple SD Gothic Neo"),
            (
                "zh-Hant-HK",
                installed_sans(&engine, &["PingFang HK", traditional]),
            ),
            (
                "zh-Hant-TW",
                installed_sans(&engine, &["PingFang TC", traditional]),
            ),
            ("en-US", simplified),
        ] {
            let db = std::mem::take(engine.font_system.db_mut());
            engine.font_system = FontSystem::new_with_locale_and_db(locale.into(), db);
            assert!(
                glyph_masks(&mut engine, "Helvetica, system-ui", "森山", 700)
                    == glyph_masks(&mut engine, family, "森山", 700),
                "{locale}"
            );
        }
        assert!(
            glyph_masks(&mut engine, "songti sc, system-ui", "雾松", 700)
                == glyph_masks(&mut engine, "Songti SC", "雾松", 700)
        );
        engine.load_font("title", FONT).unwrap();
        let mut expected = glyph_masks(&mut engine, "title", "设置A", 400);
        expected.extend(glyph_masks(&mut engine, simplified, "松", 600));
        assert!(glyph_masks(&mut engine, "title, system-ui", "设置A松", 700) == expected);
    }

    #[test]
    fn declared_han_fallback_precedes_an_unrelated_exact_weight() {
        // Isolate this stack from the host's installed CJK fonts.
        let mut engine = TextEngine::new();
        engine.font_system =
            FontSystem::new_with_locale_and_db("zh-CN".into(), fontdb::Database::new());
        let font = FontRef::new(FONT).unwrap();
        let mut other = narrow_font();
        let weight = font.os2().unwrap().shape().us_weight_class_byte_range();
        other[table_offset(&font, b"OS/2")..][weight].copy_from_slice(&700u16.to_be_bytes());
        engine.load_font("other", &other).unwrap();
        let stack = "system-ui, labels, sans-serif";
        let before = engine.measure(stack, 700, false, 32.0, "设置");
        engine.load_font("labels", FONT).unwrap();
        let after = engine.measure(stack, 700, false, 32.0, "设置");
        assert_eq!(after, engine.measure("labels", 400, false, 32.0, "设置"));
        assert_eq!(after[0], before[0] * 2.0);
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
        let width = |engine: &mut TextEngine, family| {
            engine.measure(family, 400, false, 100.0, "Label设置")[0]
        };
        engine.load_font("title", FONT).unwrap();
        engine.load_font("Title", FONT).unwrap();
        let original = width(&mut engine, "title");

        // Halve the advances without changing the family or weight.
        engine.load_font("title", &narrow_font()).unwrap();
        assert!((width(&mut engine, "'title', sans-serif") * 2.0 - original).abs() < 0.01);
        assert_eq!(width(&mut engine, "Title"), original);
        // A readable face can still contain only zero-length names.
        let font = FontRef::new(FONT).unwrap();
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
