//! Office Open XML and legacy binary Office files to Markdown through office_oxide, under limits sized for the
//! reader's 64 MiB memory: a zip bomb is refused by office_oxide's package limits before it inflates.

use std::io::Cursor;

use office_oxide::{Document, DocumentFormat, limits::Limits, options::ParseOptions};

/// The file types the reader knows; the code is the first byte of a `reader_document` request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Format {
    Docx,
    Xlsx,
    Pptx,
    Doc,
    Xls,
    Ppt,
    Odt,
    Ods,
    Odp,
}

impl Format {
    pub fn from_code(code: u8) -> Option<Self> {
        Some(match code {
            0 => Self::Docx,
            1 => Self::Xlsx,
            2 => Self::Pptx,
            3 => Self::Doc,
            4 => Self::Xls,
            5 => Self::Ppt,
            6 => Self::Odt,
            7 => Self::Ods,
            8 => Self::Odp,
            _ => return None,
        })
    }
}

/// The largest file a request may carry (the backend refuses larger ones before calling).
pub const MAX_FILE_BYTES: usize = 16 * 1024 * 1024;
/// Decompressed bytes read from one package, and from one part of it.
pub const MAX_PACKAGE_BYTES: u64 = 40 * 1024 * 1024;
pub const MAX_PART_BYTES: u64 = 24 * 1024 * 1024;
/// Entries one package may hold.
pub const MAX_PACKAGE_ENTRIES: usize = 8192;

/// A conversion's result.
pub struct Read {
    pub markdown: String,
    pub truncated: bool,
    pub warnings: Vec<String>,
}

impl Read {
    pub fn to_json(&self) -> String {
        serde_json::json!({ "markdown": self.markdown, "truncated": self.truncated, "warnings": self.warnings }).to_string()
    }
}

/// Cuts `text` to at most `limit` characters on a character boundary; true when it was cut.
pub fn clip(text: &mut String, limit: usize) -> bool {
    match text.char_indices().nth(limit) {
        Some((at, _)) => {
            text.truncate(at);
            true
        }
        None => false,
    }
}

fn limits() -> Limits {
    let mut limits = Limits::default();
    limits.package_entries = MAX_PACKAGE_ENTRIES;
    limits.package_bytes = MAX_PACKAGE_BYTES;
    limits.part_bytes = MAX_PART_BYTES;
    limits.inflate_ratio = 200;
    limits.embedded_depth = 1;
    limits.embedded_packages = 8;
    limits.text_chars = 8 * 1024 * 1024;
    limits.memory_bytes = 16 * 1024 * 1024;
    limits
}

pub fn markdown(file: &[u8], format: Format, limit: usize) -> Result<Read, String> {
    if file.len() > MAX_FILE_BYTES {
        return Err(format!("the file is larger than {} MiB", MAX_FILE_BYTES / 1024 / 1024));
    }
    let format = match format {
        Format::Docx => DocumentFormat::Docx,
        Format::Xlsx => DocumentFormat::Xlsx,
        Format::Pptx => DocumentFormat::Pptx,
        Format::Doc => DocumentFormat::Doc,
        Format::Xls => DocumentFormat::Xls,
        Format::Ppt => DocumentFormat::Ppt,
        _ => return Err("not an Office format".into()),
    };
    let mut options = ParseOptions::default();
    options.limits = limits();
    // SAFETY: office_oxide wants a `'static` reader. The request region outlives this function (the host frees it
    // after the call returns) and the document is dropped before this function returns, so the slice is never read
    // after the call.
    let file: &'static [u8] = unsafe { std::mem::transmute::<&[u8], &'static [u8]>(file) };
    let document = Document::from_reader_with(Cursor::new(file), format, &options).map_err(|error| error.to_string())?;
    let warnings: Vec<String> = document
        .damage()
        .into_iter()
        .filter(|damage| damage.is_loss())
        .map(|damage| match damage.part {
            Some(part) => format!("{part}: {}", damage.detail),
            None => damage.detail,
        })
        .take(16)
        .collect();
    let mut markdown = document.to_markdown();
    drop(document);
    let truncated = clip(&mut markdown, limit);
    Ok(Read { markdown, truncated, warnings })
}
