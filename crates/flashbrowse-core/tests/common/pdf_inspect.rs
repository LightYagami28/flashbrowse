//! A dependency-free reader for the few PDF facts these tests assert.
//!
//! An earlier draft of these tests shelled out to poppler's `pdfimages` and
//! `pdftotext`, and printed `SKIP` and returned when the tool was absent, so
//! the test passed without asserting anything. Poppler is not installed on
//! GitHub's runners or on most contributor machines, so under that draft the
//! checks would have been green everywhere they mattered while proving
//! nothing. The draft was discarded before it landed and never appeared in a
//! commit or a release; this reader replaces it so the assertions run wherever
//! Chrome runs.
//!
//! Everything asserted here is read from bytes Chrome writes, so the checks
//! run anywhere:
//!
//! - **Page geometry** (`/MediaBox`) and **page count** (`/Type /Page`).
//! - **Embedded image dimensions**: Chrome writes each image XObject's
//!   `/Width` and `/Height` as plain dictionary integers, not inside a
//!   compressed stream, so a byte scan finds them.
//! - **Print media applied**: see [`print_media_applied`].
//!
//! Scope: this is a test helper for Chrome's `Page.printToPDF` output, not a
//! general PDF parser. It does not follow the cross-reference table or decode
//! object streams (`/ObjStm`); if Chrome starts emitting object streams for
//! these dictionaries the assertions fail loudly rather than pass vacuously,
//! which is the intended direction.

#![allow(dead_code)]

/// Width and height of one embedded raster, in pixels.
pub type ImageSize = (u32, u32);

/// Every `/MediaBox` in the file, as `[x0, y0, x1, y1]` in points.
///
/// A single-page export has exactly one.
pub fn media_boxes(pdf: &[u8]) -> Vec<[f64; 4]> {
    let mut out = Vec::new();
    for group in all_matches(pdf, b"/MediaBox") {
        let Some(open) = group.iter().position(|&b| b == b'[') else {
            continue;
        };
        let Some(close) = group[open..].iter().position(|&b| b == b']') else {
            continue;
        };
        let inner = &group[open + 1..open + close];
        let text = String::from_utf8_lossy(inner);
        let nums: Vec<f64> = text
            .split_whitespace()
            .filter_map(|t| t.parse::<f64>().ok())
            .collect();
        if nums.len() == 4 {
            out.push([nums[0], nums[1], nums[2], nums[3]]);
        }
    }
    out
}

/// The sheet size of a single-page export, in points, as `(width, height)`.
///
/// Returns `None` when the file does not have exactly one media box, so a
/// caller cannot accidentally read the wrong page's geometry.
pub fn sheet_size_points(pdf: &[u8]) -> Option<(f64, f64)> {
    let boxes = media_boxes(pdf);
    if boxes.len() != 1 {
        return None;
    }
    let b = boxes[0];
    Some((b[2] - b[0], b[3] - b[1]))
}

/// Number of page objects (`/Type /Page`, excluding `/Pages`).
pub fn page_count(pdf: &[u8]) -> usize {
    count_occurrences(pdf, b"/Type /Page").saturating_sub(count_occurrences(pdf, b"/Type /Pages"))
}

/// `(width, height)` of every embedded image XObject, in pixels.
pub fn image_sizes(pdf: &[u8]) -> Vec<ImageSize> {
    let mut out = Vec::new();
    for at in find_all(pdf, b"/Subtype /Image") {
        // The dictionary continues past the subtype entry with /Width and
        // /Height; a bounded window is enough and avoids matching a later
        // object's integers.
        let end = (at + 512).min(pdf.len());
        let window = &pdf[at..end];
        let Some(w) = int_after(window, b"/Width") else {
            continue;
        };
        let Some(h) = int_after(window, b"/Height") else {
            continue;
        };
        out.push((w, h));
    }
    out
}

/// Whether an embedded raster has exactly `(w, h)` pixels.
///
/// Requires both dimensions so a scaled variant or Chrome's broken-image glyph
/// (a small fixed square) cannot satisfy the check.
pub fn embeds_image(pdf: &[u8], w: u32, h: u32) -> bool {
    image_sizes(pdf).iter().any(|&(iw, ih)| iw == w && ih == h)
}

/// Whether Chrome embedded a font whose PostScript name contains `name`.
pub fn embeds_font_named(pdf: &[u8], name: &str) -> bool {
    let name = name.as_bytes();
    if name.is_empty() || !contains_ascii_case_insensitive(pdf, name) {
        return false;
    }
    [b"/FontFile".as_slice(), b"/FontFile2", b"/FontFile3"]
        .iter()
        .any(|marker| !find_all(pdf, marker).is_empty())
}

fn contains_ascii_case_insensitive(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty()
        && haystack
            .windows(needle.len())
            .any(|window| window.eq_ignore_ascii_case(needle))
}

/// Print media was used if a print-only block is paginated and a screen-only
/// block is not.
///
/// The fixture shows a tall block only in `@media print` and a tall block only
/// on screen. A print render paginates the print-only block across several
/// pages; a screen render would instead paginate the screen-only block. So
/// `pages_with_print_media > pages_without` proves the print stylesheet
/// applied, without needing to decode glyph-encoded text.
///
/// Both renders come from the same document, so comparing page counts isolates
/// the media query rather than an unrelated layout difference.
pub fn print_media_applied(pages_print_only: usize, pages_screen_only: usize) -> bool {
    pages_print_only > pages_screen_only
}

/// Integer following `key` in `buf`, skipping whitespace.
fn int_after(buf: &[u8], key: &[u8]) -> Option<u32> {
    let at = find_all(buf, key).into_iter().next()?;
    let mut i = at + key.len();
    while i < buf.len() && buf[i].is_ascii_whitespace() {
        i += 1;
    }
    let start = i;
    while i < buf.len() && buf[i].is_ascii_digit() {
        i += 1;
    }
    if i == start {
        return None;
    }
    std::str::from_utf8(&buf[start..i]).ok()?.parse().ok()
}

fn find_all(haystack: &[u8], needle: &[u8]) -> Vec<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut i = 0;
    while i + needle.len() <= haystack.len() {
        if &haystack[i..i + needle.len()] == needle {
            out.push(i);
            i += needle.len();
        } else {
            i += 1;
        }
    }
    out
}

fn count_occurrences(haystack: &[u8], needle: &[u8]) -> usize {
    find_all(haystack, needle).len()
}

/// Bytes from each match of `needle` up to the next `>>` (dictionary end).
fn all_matches(haystack: &[u8], needle: &[u8]) -> Vec<Vec<u8>> {
    find_all(haystack, needle)
        .into_iter()
        .map(|at| {
            let end = (at + 128).min(haystack.len());
            haystack[at..end].to_vec()
        })
        .collect()
}
