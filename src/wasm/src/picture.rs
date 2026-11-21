//! Images for a model: PNG, JPEG, GIF (first frame) or WebP is decoded within bounds, turned upright (EXIF
//! orientation), sized to the model limits (long edge at most `MAX_EDGE`, at most `MAX_PIXELS` pixels, never
//! enlarged) and kept, without its metadata, until it is encoded again as PNG or JPEG. Raw pixels (a page image
//! from the PDF reader) take the same path.

use std::io::Cursor;

use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::{CompressionType, FilterType as PngFilter, PngEncoder};
use image::{DynamicImage, ImageDecoder, ImageEncoder, ImageFormat, ImageReader, Limits, RgbImage, RgbaImage};

/// The largest encoded image a call may carry.
pub const MAX_FILE_BYTES: usize = 24 * 1024 * 1024;
/// Decoding limits: width and height, and the memory the decoder may hold (a 4K screenshot is 33 MB as RGBA).
pub const MAX_DIMENSION: u32 = 16384;
pub const MAX_DECODE_BYTES: u64 = 40 * 1024 * 1024;
/// What a model receives (DeepSeek's attachment-local policy, with a smaller pixel budget).
pub const MAX_EDGE: u32 = 2048;
pub const MAX_PIXELS: u64 = 4_000_000;

pub struct Picture {
    format: &'static str,
    source: (u32, u32),
    image: DynamicImage,
    alpha: bool,
    metadata: bool,
}

/// The size within `MAX_EDGE` and `MAX_PIXELS` that keeps the aspect ratio; the image itself when it fits.
pub fn fitted(width: u32, height: u32) -> (u32, u32) {
    let (w, h) = (f64::from(width), f64::from(height));
    let scale = (f64::from(MAX_EDGE) / w.max(h)).min((MAX_PIXELS as f64 / (w * h)).sqrt()).min(1.0);
    if scale >= 1.0 {
        return (width, height);
    }
    (((w * scale).floor() as u32).max(1), ((h * scale).floor() as u32).max(1))
}

fn opaque(image: &DynamicImage) -> bool {
    match image {
        DynamicImage::ImageRgba8(pixels) => pixels.pixels().all(|pixel| pixel[3] == 255),
        DynamicImage::ImageLumaA8(pixels) => pixels.pixels().all(|pixel| pixel[1] == 255),
        other => !other.color().has_alpha() || other.to_rgba8().pixels().all(|pixel| pixel[3] == 255),
    }
}

impl Picture {
    fn finish(format: &'static str, image: DynamicImage, metadata: bool) -> Result<Self, String> {
        let source = (image.width(), image.height());
        let alpha = !opaque(&image);
        // Eight bits per channel, RGB or RGBA: what every provider accepts and the encoders write.
        let image = if alpha { DynamicImage::ImageRgba8(image.into_rgba8()) } else { DynamicImage::ImageRgb8(image.into_rgb8()) };
        let target = fitted(source.0, source.1);
        let image = if target == source { image } else { area_resize(&image, target)? };
        Ok(Self { format, source, image, alpha, metadata })
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, String> {
        if bytes.len() > MAX_FILE_BYTES {
            return Err(format!("the image is larger than {} MiB", MAX_FILE_BYTES / 1024 / 1024));
        }
        let reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format().map_err(|error| error.to_string())?;
        let format = match reader.format() {
            Some(ImageFormat::Png) => "png",
            Some(ImageFormat::Jpeg) => "jpeg",
            Some(ImageFormat::Gif) => "gif",
            Some(ImageFormat::WebP) => "webp",
            _ => return Err("not a PNG, JPEG, GIF or WebP image".into()),
        };
        let mut limits = Limits::default();
        limits.max_image_width = Some(MAX_DIMENSION);
        limits.max_image_height = Some(MAX_DIMENSION);
        limits.max_alloc = Some(MAX_DECODE_BYTES);
        let mut reader = reader;
        reader.limits(limits);
        let mut decoder = reader.into_decoder().map_err(|error| error.to_string())?;
        let (width, height) = decoder.dimensions();
        let bytes_needed = u64::from(width) * u64::from(height) * u64::from(decoder.color_type().bytes_per_pixel());
        if bytes_needed > MAX_DECODE_BYTES {
            return Err(format!("the image is {width}×{height} pixels, more than the reader decodes"));
        }
        let orientation = decoder.orientation().map_err(|error| error.to_string())?;
        let metadata = decoder.exif_metadata().ok().flatten().is_some() || decoder.icc_profile().ok().flatten().is_some();
        let mut image = DynamicImage::from_decoder(decoder).map_err(|error| error.to_string())?;
        image.apply_orientation(orientation);
        Self::finish(format, image, metadata)
    }

    /// An image already sized by `Pixels` (raw page pixels).
    fn sized(image: DynamicImage, source: (u32, u32)) -> Self {
        let alpha = !opaque(&image);
        let image = if alpha { DynamicImage::ImageRgba8(image.to_rgba8()) } else { DynamicImage::ImageRgb8(image.to_rgb8()) };
        Self { format: "pixels", source, image, alpha, metadata: false }
    }

    pub fn facts_json(&self) -> String {
        serde_json::json!({
            "format": self.format, "sourceWidth": self.source.0, "sourceHeight": self.source.1,
            "width": self.image.width(), "height": self.image.height(), "alpha": self.alpha, "metadata": self.metadata
        })
        .to_string()
    }

    /// `kind` 0 is PNG, 1 JPEG (only for an opaque image) at `quality`; `scale` in thousandths of the kept size.
    pub fn encode(&self, kind: u8, quality: u8, scale: u32) -> Result<Vec<u8>, String> {
        let scale = scale.clamp(1, 1000);
        let resized;
        let image = if scale == 1000 {
            &self.image
        } else {
            let width = ((u64::from(self.image.width()) * u64::from(scale)) / 1000).max(1) as u32;
            let height = ((u64::from(self.image.height()) * u64::from(scale)) / 1000).max(1) as u32;
            resized = area_resize(&self.image, (width, height))?;
            &resized
        };
        let mut out = Vec::new();
        match kind {
            0 => PngEncoder::new_with_quality(&mut out, CompressionType::Fast, PngFilter::Adaptive)
                .write_image(image.as_bytes(), image.width(), image.height(), image.color().into())
                .map_err(|error| error.to_string())?,
            1 if !self.alpha => JpegEncoder::new_with_quality(&mut out, quality.clamp(1, 100))
                .write_image(image.as_bytes(), image.width(), image.height(), image.color().into())
                .map_err(|error| error.to_string())?,
            1 => return Err("an image with transparency is kept as PNG".into()),
            _ => return Err("unknown encoding".into()),
        }
        Ok(out)
    }
}

/// Raw pixels arriving row by row (a PDF page image can be 26 MB): each source row is added into the output row it
/// falls in (area averaging), so memory stays the size of the model image whatever the source size.
pub struct Pixels {
    width: u32,
    height: u32,
    /// 1 = one bit per pixel grey (rows padded to bytes), 2 = RGB, 3 = RGBA (pdf.js `ImageKind`).
    kind: u8,
    out: (u32, u32),
    row: u32,
    sums: Vec<u32>,
    counts: Vec<u32>,
    current: u32,
    pixels: Vec<u8>,
}

impl Pixels {
    pub fn begin(bytes: &[u8]) -> Result<Self, String> {
        let header = bytes.get(..9).ok_or("truncated pixel header")?;
        let width = u32::from_le_bytes(header[0..4].try_into().map_err(|_| "truncated pixel header")?);
        let height = u32::from_le_bytes(header[4..8].try_into().map_err(|_| "truncated pixel header")?);
        Self::sized_to(width, height, header[8], fitted(width, height))
    }

    /// Rows of a `width`×`height` image of `kind` averaged into `out`.
    fn sized_to(width: u32, height: u32, kind: u8, out: (u32, u32)) -> Result<Self, String> {
        if width == 0 || height == 0 || width > 4 * MAX_DIMENSION || height > 4 * MAX_DIMENSION || !(1..=3).contains(&kind) {
            return Err("the pixel size or kind is out of range".into());
        }
        let channels = if kind == 3 { 4 } else { 3 };
        Ok(Self {
            width,
            height,
            kind,
            out,
            row: 0,
            sums: vec![0; out.0 as usize * channels],
            counts: vec![0; out.0 as usize],
            current: 0,
            pixels: Vec::with_capacity(out.0 as usize * out.1 as usize * channels),
        })
    }

    fn channels(&self) -> usize {
        if self.kind == 3 { 4 } else { 3 }
    }

    pub fn row_bytes(&self) -> usize {
        match self.kind {
            1 => self.width.div_ceil(8) as usize,
            2 => self.width as usize * 3,
            _ => self.width as usize * 4,
        }
    }

    fn flush(&mut self) {
        let channels = self.channels();
        for (column, &count) in self.counts.iter().enumerate() {
            for channel in 0..channels {
                let sum = self.sums[column * channels + channel];
                self.pixels.push(if count == 0 { 0 } else { ((sum + count / 2) / count) as u8 });
            }
        }
        self.sums.iter_mut().for_each(|value| *value = 0);
        self.counts.iter_mut().for_each(|value| *value = 0);
        self.current += 1;
    }

    /// Adds whole rows; `bytes` is a multiple of `row_bytes`.
    pub fn rows(&mut self, bytes: &[u8]) -> Result<(), String> {
        let size = self.row_bytes();
        if bytes.len() % size != 0 {
            return Err("pixel rows must be whole".into());
        }
        let channels = self.channels();
        for source in bytes.chunks_exact(size) {
            if self.row >= self.height {
                return Err("more pixel rows than the image has".into());
            }
            let target = (u64::from(self.row) * u64::from(self.out.1) / u64::from(self.height)) as u32;
            while self.current < target {
                self.flush();
            }
            for x in 0..self.width as usize {
                let column = (x as u64 * u64::from(self.out.0) / u64::from(self.width)) as usize;
                let at = column * channels;
                match self.kind {
                    1 => {
                        let value = if source[x / 8] & (0x80 >> (x % 8)) != 0 { 255 } else { 0 };
                        for channel in 0..3 {
                            self.sums[at + channel] += value;
                        }
                    }
                    _ => {
                        for channel in 0..channels {
                            self.sums[at + channel] += u32::from(source[x * channels + channel]);
                        }
                    }
                }
                self.counts[column] += 1;
            }
            self.row += 1;
        }
        Ok(())
    }

    pub fn finish(mut self) -> Result<Picture, String> {
        if self.row != self.height {
            return Err(format!("{} of {} pixel rows arrived", self.row, self.height));
        }
        while self.current < self.out.1 {
            self.flush();
        }
        let (width, height) = self.out;
        let source = (self.width, self.height);
        let image = if self.kind == 3 {
            RgbaImage::from_raw(width, height, self.pixels).map(DynamicImage::ImageRgba8)
        } else {
            RgbImage::from_raw(width, height, self.pixels).map(DynamicImage::ImageRgb8)
        }
        .ok_or("the pixel rows do not fill the image")?;
        Ok(Picture::sized(image, source))
    }
}

/// `image` (RGB8 or RGBA8) averaged down to `target` by area: memory stays the size of the result, unlike a filtered
/// resize whose floating-point passes would need several times the source in the module's 64 MiB.
fn area_resize(image: &DynamicImage, target: (u32, u32)) -> Result<DynamicImage, String> {
    let kind = if image.color().has_alpha() { 3 } else { 2 };
    let mut pixels = Pixels::sized_to(image.width(), image.height(), kind, target)?;
    pixels.rows(image.as_bytes())?;
    Ok(pixels.finish()?.image)
}
