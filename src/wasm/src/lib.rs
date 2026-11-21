//! Assistant's attachment reader (S8, S9 of the assistant rethink, 20 Nov). Every export is called through the
//! Valley module ABI from the backend (`api.wasm.call`): bytes in, one response frame out (status byte, payload).
//!
//! - `reader_document`: an Office or OpenDocument file becomes Markdown (`office` for docx/xlsx/pptx/doc/xls/ppt
//!   through office_oxide, `odf` for odt/ods/odp).
//! - `reader_image_open`: an encoded image is decoded within bounds, sized for a model (long edge, pixel budget) and
//!   kept for the next call; `reader_pixels_begin` / `_rows` / `_end` do the same for raw pixels (a PDF page image)
//!   arriving row by row.
//! - `reader_image_encode`: the kept image as PNG or JPEG at a given quality (the caller runs the quality ladder).
//! - `reader_reset`: drops the kept image.
//!
//! Hostile input never takes the host down: sizes are checked before work starts, office_oxide and the ODF reader
//! bound decompression (a zip bomb is refused), output is capped, and every call runs on a work budget (`fuel`):
//! a call that allocates more than its budget traps, which the host reports as a failed call and the backend turns
//! into an error result. Nothing here reads a clock, a file or the network; the only import is `env.memory`.

mod fuel;
mod odf;
mod office;
mod picture;

use std::cell::RefCell;

use valley_plugin_abi::{ABI_VERSION, Status, encode_response, pack_region};

#[global_allocator]
static ALLOCATOR: fuel::Metered = fuel::Metered;

thread_local! {
    static PICTURE: RefCell<Option<picture::Picture>> = const { RefCell::new(None) };
    static PIXELS: RefCell<Option<picture::Pixels>> = const { RefCell::new(None) };
}

/// The input region of a call. The host writes it into memory from `valley_alloc` and frees it after the call.
fn input<'a>(ptr: u32, len: u32) -> &'a [u8] {
    if ptr == 0 || len == 0 {
        return &[];
    }
    // SAFETY: the host passes a region it obtained from `valley_alloc(len)` and keeps it alive until the call
    // returns; nothing in this module frees or writes it.
    unsafe { std::slice::from_raw_parts(ptr as usize as *const u8, len as usize) }
}

fn leak(bytes: Vec<u8>) -> u64 {
    let boxed = bytes.into_boxed_slice();
    let len = u32::try_from(boxed.len()).unwrap_or(0);
    let ptr = Box::into_raw(boxed).cast::<u8>() as usize;
    pack_region(u32::try_from(ptr).unwrap_or(0), len)
}

/// Runs one export on `budget` bytes of allocation and answers with its result or its error message.
fn answer(budget: usize, work: impl FnOnce() -> Result<Vec<u8>, String>) -> u64 {
    fuel::refill(budget);
    let result = work();
    fuel::unlimited();
    match result {
        Ok(bytes) => leak(encode_response(Status::Ok, &bytes)),
        Err(message) => leak(encode_response(Status::Error, message.as_bytes())),
    }
}

/// Input: one format byte (`office::Format`), a `u32` LE output limit in characters, then the file.
/// Output: JSON `{ "markdown", "truncated", "warnings" }`.
#[unsafe(no_mangle)]
pub extern "C" fn reader_document(ptr: u32, len: u32) -> u64 {
    let bytes = input(ptr, len);
    answer(fuel::DOCUMENT_BUDGET, || {
        let (&code, rest) = bytes.split_first().ok_or("empty request")?;
        let (limit, file) = rest.split_at_checked(4).ok_or("truncated request")?;
        let limit = u32::from_le_bytes(limit.try_into().map_err(|_| "truncated request")?) as usize;
        let format = office::Format::from_code(code).ok_or("unknown document format")?;
        let read = match format {
            office::Format::Odt | office::Format::Ods | office::Format::Odp => odf::markdown(file, format, limit),
            _ => office::markdown(file, format, limit),
        }?;
        Ok(read.to_json().into_bytes())
    })
}

/// Input: the encoded image. Output: JSON facts of the kept, model-sized image (see `picture::Facts`).
#[unsafe(no_mangle)]
pub extern "C" fn reader_image_open(ptr: u32, len: u32) -> u64 {
    let bytes = input(ptr, len);
    answer(fuel::IMAGE_BUDGET, || {
        PICTURE.with(|kept| kept.borrow_mut().take());
        let picture = picture::Picture::decode(bytes)?;
        let facts = picture.facts_json();
        PICTURE.with(|kept| *kept.borrow_mut() = Some(picture));
        Ok(facts.into_bytes())
    })
}

/// Input: `u32` LE width, `u32` LE height, one kind byte (1 one-bit grey, 2 RGB, 3 RGBA). Output: JSON
/// `{ "rowBytes" }`; the rows follow in `reader_pixels_rows` calls and `reader_pixels_end` keeps the sized image.
#[unsafe(no_mangle)]
pub extern "C" fn reader_pixels_begin(ptr: u32, len: u32) -> u64 {
    let bytes = input(ptr, len);
    answer(fuel::IMAGE_BUDGET, || {
        PICTURE.with(|kept| kept.borrow_mut().take());
        let pixels = picture::Pixels::begin(bytes)?;
        let size = pixels.row_bytes();
        PIXELS.with(|open| *open.borrow_mut() = Some(pixels));
        Ok(serde_json::json!({ "rowBytes": size }).to_string().into_bytes())
    })
}

/// Input: whole rows of the open pixel image.
#[unsafe(no_mangle)]
pub extern "C" fn reader_pixels_rows(ptr: u32, len: u32) -> u64 {
    let bytes = input(ptr, len);
    answer(fuel::IMAGE_BUDGET, || {
        PIXELS.with(|open| open.borrow_mut().as_mut().ok_or("no pixel image is open")?.rows(bytes))?;
        Ok(Vec::new())
    })
}

/// Output: JSON facts of the kept, model-sized image (as `reader_image_open`).
#[unsafe(no_mangle)]
pub extern "C" fn reader_pixels_end(_ptr: u32, _len: u32) -> u64 {
    answer(fuel::IMAGE_BUDGET, || {
        let pixels = PIXELS.with(|open| open.borrow_mut().take()).ok_or("no pixel image is open")?;
        let picture = pixels.finish()?;
        let facts = picture.facts_json();
        PICTURE.with(|kept| *kept.borrow_mut() = Some(picture));
        Ok(facts.into_bytes())
    })
}

/// Input: one byte for the encoding (0 PNG, 1 JPEG), one byte JPEG quality (1-100), then an optional `u32` LE scale
/// in thousandths (1000 = the kept size) for a smaller variant. Output: the encoded bytes.
#[unsafe(no_mangle)]
pub extern "C" fn reader_image_encode(ptr: u32, len: u32) -> u64 {
    let bytes = input(ptr, len);
    answer(fuel::IMAGE_BUDGET, || {
        let kind = *bytes.first().ok_or("empty request")?;
        let quality = *bytes.get(1).ok_or("truncated request")?;
        let scale = match bytes.get(2..6) {
            Some(value) => u32::from_le_bytes(value.try_into().map_err(|_| "truncated request")?),
            None => 1000,
        };
        PICTURE.with(|kept| {
            let kept = kept.borrow();
            let picture = kept.as_ref().ok_or("no image is open")?;
            picture.encode(kind, quality, scale)
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn reader_reset(_ptr: u32, _len: u32) -> u64 {
    PICTURE.with(|kept| kept.borrow_mut().take());
    PIXELS.with(|open| open.borrow_mut().take());
    answer(fuel::IMAGE_BUDGET, || Ok(Vec::new()))
}

#[unsafe(no_mangle)]
pub extern "C" fn valley_abi_version() -> u32 {
    ABI_VERSION
}

#[unsafe(no_mangle)]
pub extern "C" fn valley_alloc(len: u32) -> u32 {
    let ptr = Box::into_raw(vec![0_u8; len as usize].into_boxed_slice()).cast::<u8>() as usize;
    u32::try_from(ptr).unwrap_or(0)
}

#[unsafe(no_mangle)]
pub extern "C" fn valley_free(ptr: u32, len: u32) {
    if ptr == 0 {
        return;
    }
    // SAFETY: `ptr`/`len` describe a boxed slice this module leaked from `valley_alloc` or a response frame; the host
    // frees each region exactly once.
    drop(unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr as usize as *mut u8, len as usize)) });
}

/// The frame-dispatched entry: the reader is driven through its named exports, so every method is unknown.
#[unsafe(no_mangle)]
pub extern "C" fn valley_call(_ptr: u32, _len: u32) -> u64 {
    leak(encode_response(Status::Error, b"the reader answers no frame methods"))
}

/// zip depends on getrandom (to write encrypted archives and extract to disk, which the reader never does). Its
/// wasm-bindgen backend is patched out (`patches/zip-9.8.1.patch`) because the plugin ABI refuses its imports, so the
/// `custom` backend (selected in `.cargo/config.toml`) answers every request with an error instead.
///
/// # Safety
/// Called by getrandom with a writable region of `len` bytes; it writes nothing.
#[unsafe(no_mangle)]
unsafe extern "Rust" fn __getrandom_v03_custom(_dest: *mut u8, _len: usize) -> Result<(), getrandom::Error> {
    Err(getrandom::Error::UNSUPPORTED)
}
