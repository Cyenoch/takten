//! Pure-Rust image decoding (PNG, WebP, JPEG), optional atlas cropping, premultiplied
//! alpha conversion, and PNG encoding for screenshots.

use std::io::Cursor;

use image::{ImageFormat, RgbaImage};

/// Optional sub-rectangle crop in source image pixels.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CropRect {
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
}

/// Premultiplies RGBA8 pixels in place (`rgb = (rgb * a + 127) / 255`) so textures match
/// the native renderer's premultiplied alpha pipeline (`BlendFactor::One / OneMinusSrcAlpha`).
pub fn premultiply_rgba(rgba: &mut [u8]) {
    for px in rgba.chunks_exact_mut(4) {
        let a = px[3] as u32;
        if a == 255 {
            continue;
        }
        if a == 0 {
            px[0] = 0;
            px[1] = 0;
            px[2] = 0;
            continue;
        }
        px[0] = ((px[0] as u32 * a + 127) / 255) as u8;
        px[1] = ((px[1] as u32 * a + 127) / 255) as u8;
        px[2] = ((px[2] as u32 * a + 127) / 255) as u8;
    }
}

/// Decodes PNG, WebP, or JPEG bytes into tightly packed RGBA8 pixels, applies an optional
/// crop rectangle, and optionally premultiplies alpha.
pub fn decode_image_rgba(
    bytes: &[u8],
    crop: Option<CropRect>,
    premultiply: bool,
) -> Result<(Vec<u8>, u32, u32), String> {
    let img = image::load_from_memory(bytes)
        .map_err(|e| format!("failed to decode image ({} bytes): {e}", bytes.len()))?;
    let rgba: RgbaImage = match crop {
        Some(r) if r.w > 0 && r.h > 0 => {
            let full_w = img.width();
            let full_h = img.height();
            if r.x >= full_w || r.y >= full_h {
                return Err(format!(
                    "image crop ({}, {}, {}, {}) out of bounds for {}x{}",
                    r.x, r.y, r.w, r.h, full_w, full_h
                ));
            }
            let cw = r.w.min(full_w - r.x);
            let ch = r.h.min(full_h - r.y);
            img.crop_imm(r.x, r.y, cw, ch).to_rgba8()
        }
        _ => img.to_rgba8(),
    };
    let (w, h) = rgba.dimensions();
    let mut raw = rgba.into_raw();
    if premultiply {
        premultiply_rgba(&mut raw);
    }
    Ok((raw, w, h))
}

/// Encodes tightly packed RGBA8 pixels as a PNG byte stream (used for `screenshot()`).
pub fn encode_png_rgba(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|p| p.checked_mul(4))
        .ok_or_else(|| format!("PNG dimensions overflow: {width}x{height}"))?;
    if width == 0 || height == 0 || rgba.len() < expected {
        return Err(format!(
            "invalid RGBA buffer for PNG {width}x{height}: {} bytes (need {expected})",
            rgba.len()
        ));
    }
    let img = RgbaImage::from_raw(width, height, rgba[..expected].to_vec())
        .ok_or_else(|| format!("failed to construct RGBA image {width}x{height}"))?;
    let mut out = Cursor::new(Vec::new());
    img.write_to(&mut out, ImageFormat::Png)
        .map_err(|e| format!("PNG encode failed: {e}"))?;
    Ok(out.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn png_roundtrip_crop_and_premultiply() {
        let src = vec![
            200, 100, 50, 128, // (0,0) semi-transparent
            255, 0, 0, 255, // (1,0) opaque red
            0, 255, 0, 0, // (0,1) transparent green
            0, 0, 255, 255, // (1,1) opaque blue
        ];
        let png = encode_png_rgba(&src, 2, 2).expect("encode png");
        let (decoded, w, h) = decode_image_rgba(&png, None, true).expect("decode png");
        assert_eq!((w, h), (2, 2));
        // (0,0) premultiplied by 128/255
        assert_eq!(&decoded[0..4], &[100, 50, 25, 128]);
        // (1,0) unchanged opaque
        assert_eq!(&decoded[4..8], &[255, 0, 0, 255]);
        // (0,1) zeroed RGB when alpha=0
        assert_eq!(&decoded[8..12], &[0, 0, 0, 0]);
        // Crop bottom-right pixel
        let (cropped, cw, ch) = decode_image_rgba(
            &png,
            Some(CropRect {
                x: 1,
                y: 1,
                w: 1,
                h: 1,
            }),
            true,
        )
        .expect("crop png");
        assert_eq!((cw, ch), (1, 1));
        assert_eq!(&cropped, &[0, 0, 255, 255]);
    }
}
