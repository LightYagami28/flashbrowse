//! PDF export regression tests.
//!
//! PDF export used to call `Page.printToPDF` with no preparation, so a page
//! exported under the default `agent-default` policy rendered with blocked
//! images (their network requests were never re-issued) and never waited for
//! webfonts. These tests prove the export now runs the same faithful-render
//! preparation as screenshots.
//!
//! **Assertion note (image):** a *blocked* `<img>` still reaches the PDF as
//! Chrome's broken-image glyph, so counting embedded images cannot tell a
//! loaded image from a broken one. These tests match the image's **pixels**:
//! the fixture PNG is 32x20 and the broken glyph is a small fixed square, so a
//! loaded image is the only one with the fixture's dimensions.
//!
//! **Assertion note (no external tools):** every assertion reads Chrome's own
//! output through `common::pdf_inspect`. An earlier draft shelled out to
//! poppler's `pdfimages` and `pdftotext` and skipped when they were absent;
//! poppler is absent from CI and from most contributor machines, so that draft
//! would have reported green without asserting anything. It was discarded
//! before landing. See the module doc for what is read and why it is sound.

mod common;

use common::pdf_inspect::{
    embeds_font_named, embeds_image, image_sizes, page_count, sheet_size_points,
};

use flashbrowse_core::{
    BrowserSession, PdfExportOptions, PdfOptions, ResourcePolicy, SessionConfig,
};

/// A 32x20 solid blue PNG. The size is deliberately not the ~14x16 broken
/// image glyph Chrome substitutes for a blocked `<img>`.
const BLUE_PNG: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x20, 0x00, 0x00, 0x00, 0x14, 0x08, 0x02, 0x00, 0x00, 0x00, 0x63, 0xF3, 0xA8,
    0x18, 0x00, 0x00, 0x00, 0x1F, 0x49, 0x44, 0x41, 0x54, 0x78, 0xDA, 0x63, 0x60, 0x60, 0xF8, 0x4F,
    0x63, 0x34, 0x6A, 0xC1, 0xA8, 0x05, 0xA3, 0x16, 0x8C, 0x5A, 0x30, 0x6A, 0xC1, 0xA8, 0x05, 0xA3,
    0x16, 0x10, 0x81, 0x00, 0x9E, 0x77, 0x7D, 0x9F, 0xD9, 0x55, 0xDF, 0x6F, 0x00, 0x00, 0x00, 0x00,
    0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
];

/// The fixture image's true pixel dimensions.
const IMG_W: u32 = 32;
const IMG_H: u32 = 20;

/// One CSS point per inch, 72 points, is the PDF user-unit scale Chrome uses.
const PTS_PER_INCH: f64 = 72.0;

const PDF_HTML: &str = "<html><body><h1>Receipt</h1>\
<img src=\"/p.png\" alt=\"receipt logo\"><p>TOTAL 42.00</p></body></html>";

/// Print-media fixture: the same tall block is print-only on one side and
/// screen-only on the other, so comparing page counts isolates the media query.
/// `2000px` block plus a line of text is taller than US Letter, so it spills
/// onto a second sheet only when the block is displayed.
const TALL: &str = "height:2000px;background:#333;";

fn print_only_html() -> String {
    format!(
        "<html><head><style>\
         .po{{display:none}}\
         @media print{{.po{{display:block;{TALL}}}}}\
         </style></head><body><p>anchor</p><div class='po'>p</div></body></html>"
    )
}

fn screen_only_html() -> String {
    format!(
        "<html><head><style>\
         .so{{display:block;{TALL}}}\
         @media print{{.so{{display:none}}}}\
         </style></head><body><p>anchor</p><div class='so'>s</div></body></html>"
    )
}

/// System TTF candidates for the `@font-face` URL. The first that exists is
/// served as `/gate.ttf`. When none exist the font test cannot run; see
/// [`font_gate_satisfied`].
const FONT_CANDIDATES: &[&str] = &[
    "/usr/share/fonts/liberation/LiberationSans-Regular.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/TTF/DejaVuSans.ttf",
    "/Library/Fonts/Arial.ttf",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "C:/Windows/Fonts/arial.ttf",
];

fn system_font() -> Option<Vec<u8>> {
    system_font_with_name().map(|(font, _)| font)
}

fn system_font_with_name() -> Option<(Vec<u8>, &'static str)> {
    const FONTS: &[(&str, &str)] = &[
        (
            "/usr/share/fonts/liberation/LiberationSans-Regular.ttf",
            "LiberationSans",
        ),
        (
            "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
            "LiberationSans",
        ),
        (
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            "DejaVuSans",
        ),
        ("/usr/share/fonts/TTF/DejaVuSans.ttf", "DejaVuSans"),
        ("/Library/Fonts/Arial.ttf", "ArialMT"),
        ("/System/Library/Fonts/Supplemental/Arial.ttf", "ArialMT"),
        ("C:/Windows/Fonts/arial.ttf", "ArialMT"),
    ];
    FONTS
        .iter()
        .find_map(|(path, name)| std::fs::read(path).ok().map(|font| (font, *name)))
}

/// HTTP server serving `html` on `/`, the blue PNG on `/p.png`, and a TTF on
/// `/gate.ttf` when one is available.
fn spawn_server(html: String) -> u16 {
    use std::io::{BufRead, BufReader, Write};
    use std::net::{Shutdown, TcpListener};
    use std::time::Duration;

    let png = BLUE_PNG.to_vec();
    let font = system_font();

    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let port = listener.local_addr().expect("addr").port();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(stream) = stream else { continue };
            let html = html.clone();
            let png = png.clone();
            let font = font.clone();
            std::thread::spawn(move || {
                let mut reader = BufReader::new(stream.try_clone().expect("clone"));
                let mut line = String::new();
                if reader.read_line(&mut line).is_err() {
                    return;
                }
                let path = line.split_whitespace().nth(1).unwrap_or("/").to_string();
                for _ in 0..20 {
                    let mut h = String::new();
                    if reader.read_line(&mut h).unwrap_or(0) == 0 || h == "\r\n" || h == "\n" {
                        break;
                    }
                }
                let (body, ctype): (Vec<u8>, &str) = if path.starts_with("/p.png") {
                    (png, "image/png")
                } else if path.starts_with("/gate.ttf") {
                    match font {
                        Some(f) => (f, "font/ttf"),
                        None => (Vec::new(), "font/ttf"),
                    }
                } else {
                    (html.into_bytes(), "text/html")
                };
                let mut stream = stream;
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(header.as_bytes());
                let _ = stream.write_all(&body);
                let _ = stream.flush();
                let _ = stream.shutdown(Shutdown::Write);
            });
        }
    });
    std::thread::sleep(Duration::from_millis(5));
    port
}

/// Serve a stylesheet and a signed font from a different origin than the page.
/// The font endpoint accepts only its original signed URL.
fn spawn_signed_font_server(
    font: Vec<u8>,
) -> (u16, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
    use std::io::{BufRead, BufReader, Write};
    use std::net::{Shutdown, TcpListener};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    let listener = TcpListener::bind("127.0.0.1:0").expect("bind signed font server");
    let port = listener.local_addr().expect("font server address").port();
    let font_hits = Arc::new(AtomicUsize::new(0));
    let thread_hits = Arc::clone(&font_hits);
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let font = font.clone();
            let hits = Arc::clone(&thread_hits);
            std::thread::spawn(move || {
                let mut stream = stream;
                let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(2)));
                let Ok(cloned) = stream.try_clone() else {
                    return;
                };
                let mut reader = BufReader::new(cloned);
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 {
                    return;
                }
                let path = line.split_whitespace().nth(1).unwrap_or("/").to_string();
                while line != "\r\n" && line != "\n" {
                    line.clear();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 {
                        break;
                    }
                }
                let (status, body, ctype, cors): (&str, Vec<u8>, &str, &str) = match path.as_str() {
                    "/style.css" => (
                        "200 OK",
                        format!(
                            "@font-face{{font-family:SignedProbe;src:url('http://127.0.0.1:{port}/signed.ttf?token=valid') format('truetype')}}"
                        )
                        .into_bytes(),
                        "text/css",
                        "",
                    ),
                    "/signed.ttf?token=valid" => {
                        hits.fetch_add(1, Ordering::SeqCst);
                        ("200 OK", font, "font/ttf", "Access-Control-Allow-Origin: *\r\n")
                    }
                    _ => ("404 Not Found", Vec::new(), "text/plain", ""),
                };
                let headers = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\n{cors}Connection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(headers.as_bytes());
                let _ = stream.write_all(&body);
                let _ = stream.flush();
                let _ = stream.shutdown(Shutdown::Write);
            });
        }
    });
    (port, font_hits)
}

/// The font test needs an actual TTF to serve; only then can it assert.
fn font_gate_satisfied() -> bool {
    system_font().is_some()
}

async fn export_with(url: &str, policy: ResourcePolicy, opts: PdfExportOptions) -> Vec<u8> {
    let mut session = BrowserSession::launch(SessionConfig {
        resource_policy: policy,
        ..Default::default()
    })
    .await
    .expect("launch");
    session.open(url).await.expect("open");
    let pdf = session
        .print_to_pdf_with_options(opts)
        .await
        .expect("pdf export");
    session.shutdown().await;
    pdf
}

async fn export(url: &str, policy: ResourcePolicy) -> Vec<u8> {
    export_with(
        url,
        policy,
        PdfExportOptions {
            timeout_ms: 5_000,
            ..Default::default()
        },
    )
    .await
}

/// The headline bug: an `agent-default` export must contain the page image.
///
/// Before the fix the export never lifted the image block, so the fixture PNG
/// was never fetched and only Chrome's broken-image glyph was embedded.
#[tokio::test]
async fn pdf_embeds_images_under_agent_default() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let port = spawn_server(PDF_HTML.to_string());
    let url = format!("http://127.0.0.1:{port}/");
    let pdf = export(&url, ResourcePolicy::AgentDefault).await;

    assert!(pdf.starts_with(b"%PDF-"), "export is not a PDF");
    assert!(
        embeds_image(&pdf, IMG_W, IMG_H),
        "agent-default PDF does not contain the {IMG_W}x{IMG_H} fixture image; \
         embedded rasters: {:?} (the blocklist was not lifted)",
        image_sizes(&pdf)
    );
}

/// A `full-render` export (no blocks) must also contain the fixture image, so
/// the two policies agree on what the page looks like.
#[tokio::test]
async fn pdf_full_render_embeds_the_image() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let port = spawn_server(PDF_HTML.to_string());
    let url = format!("http://127.0.0.1:{port}/");
    let pdf = export(&url, ResourcePolicy::FullRender).await;

    assert!(
        embeds_image(&pdf, IMG_W, IMG_H),
        "full-render PDF missing the {IMG_W}x{IMG_H} image; rasters: {:?}",
        image_sizes(&pdf)
    );
}

/// PDF export must render with print media, so `@media print` rules apply.
///
/// Verified without poppler: a print-only tall block paginates, a screen-only
/// tall block does not. If the export used screen media the relationship would
/// invert, so this cannot pass by accident. This also pins that
/// `Page.printToPDF` lays out in a print context on its own, so no
/// `Emulation.setEmulatedMedia` override is needed.
#[tokio::test]
async fn pdf_uses_print_media() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }

    let print_port = spawn_server(print_only_html());
    let print_url = format!("http://127.0.0.1:{print_port}/");
    let print_pdf = export(&print_url, ResourcePolicy::AgentDefault).await;
    let print_pages = page_count(&print_pdf);

    let screen_port = spawn_server(screen_only_html());
    let screen_url = format!("http://127.0.0.1:{screen_port}/");
    let screen_pdf = export(&screen_url, ResourcePolicy::AgentDefault).await;
    let screen_pages = page_count(&screen_pdf);

    assert!(
        common::pdf_inspect::print_media_applied(print_pages, screen_pages),
        "the print-only block must paginate ({print_pages} pages) and the \
         screen-only block must not ({screen_pages} pages); a non-increasing \
         relationship means screen media was used"
    );
}

/// Explicit paper size must set the sheet geometry exactly.
#[tokio::test]
async fn pdf_paper_size_sets_sheet_geometry() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let port = spawn_server("<html><body><p>hello</p></body></html>".to_string());
    let url = format!("http://127.0.0.1:{port}/");
    let pdf = export_with(
        &url,
        ResourcePolicy::AgentDefault,
        PdfExportOptions {
            paper_width: 4.0,
            paper_height: 6.0,
            timeout_ms: 5_000,
            ..Default::default()
        },
    )
    .await;

    let (w, h) = sheet_size_points(&pdf).expect("exactly one page with a MediaBox");
    // 4in x 6in at 72 points per inch. Allow a point of rounding.
    assert!(
        (w - 4.0 * PTS_PER_INCH).abs() <= 1.0 && (h - 6.0 * PTS_PER_INCH).abs() <= 1.0,
        "expected a 4x6in sheet (288x432 pt), got {w}x{h} pt"
    );
}

/// `prefer_css_page_size` must take the sheet size from the CSS `@page` rule
/// and ignore `paper_width`/`paper_height`.
///
/// This is a regression test for the flag being sent to Chrome under the wrong
/// key (`preferCssPageSize`), where an unknown parameter is ignored silently:
/// the paper dimensions won even though the flag was set.
#[tokio::test]
async fn prefer_css_page_size_overrides_paper_dimensions() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let html = "<html><head><style>@page{size:4in 6in;margin:0}\
                </style></head><body><p>hello</p></body></html>"
        .to_string();
    let port = spawn_server(html);
    let url = format!("http://127.0.0.1:{port}/");

    // Deliberately conflicting: paper says 5x7, the @page rule says 4x6. With
    // the flag honored, the @page rule must win.
    let pdf = export_with(
        &url,
        ResourcePolicy::AgentDefault,
        PdfExportOptions {
            paper_width: 5.0,
            paper_height: 7.0,
            prefer_css_page_size: true,
            timeout_ms: 5_000,
            ..Default::default()
        },
    )
    .await;

    let (w, h) = sheet_size_points(&pdf).expect("exactly one page with a MediaBox");
    assert!(
        (w - 4.0 * PTS_PER_INCH).abs() <= 1.0 && (h - 6.0 * PTS_PER_INCH).abs() <= 1.0,
        "@page must win over paper_width/paper_height when prefer_css_page_size \
         is set: expected 288x432 pt, got {w}x{h} pt (the flag was ignored)"
    );
}

/// Explicit paper dimensions remain the fallback when no CSS `@page` size is
/// declared, even when CSS preference is enabled.
#[tokio::test]
async fn prefer_css_page_size_uses_dimensions_without_css_page_rule() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let port = spawn_server("<html><body><p>hello</p></body></html>".to_string());
    let url = format!("http://127.0.0.1:{port}/");
    let pdf = export_with(
        &url,
        ResourcePolicy::AgentDefault,
        PdfExportOptions {
            paper_width: 6.0,
            paper_height: 9.0,
            prefer_css_page_size: true,
            timeout_ms: 5_000,
            ..Default::default()
        },
    )
    .await;
    let (width, height) = sheet_size_points(&pdf).expect("one page with a MediaBox");
    assert!(
        (width - 6.0 * PTS_PER_INCH).abs() <= 1.0 && (height - 9.0 * PTS_PER_INCH).abs() <= 1.0,
        "paper dimensions should be used without a CSS @page size, got {width}x{height} pt"
    );
}

/// A PDF export must wait for and embed the page's webfont.
///
/// The webfont is blocked during load under `agent-default`, so this also
/// covers the re-request path: the face must end `loaded`, not `error`. A
/// missing font is a skip locally and a failure under
/// `FLASHBROWSE_REQUIRE_TEST_DEPS` (set in CI, which installs a font), because
/// a silently skipped assertion is what let an earlier gap survive.
#[tokio::test]
async fn pdf_waits_for_fonts() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    if !font_gate_satisfied() {
        // A font is required to assert anything here. Lenient locally, a hard
        // failure in CI, where a font is installed.
        flashbrowse_cdp::test_support::skip(&format!(
            "no system TTF found in {FONT_CANDIDATES:?}; the font-readiness test needs one"
        ));
        return;
    }
    let html = "<html><head><style>\
        @font-face{font-family:G;src:url('/gate.ttf') format('truetype');}\
        body{font-family:G,serif;}</style></head>\
        <body><p>Gated font text</p></body></html>"
        .to_string();
    let port = spawn_server(html);
    let url = format!("http://127.0.0.1:{port}/");

    let mut session = BrowserSession::launch(SessionConfig::default())
        .await
        .expect("launch");
    session.open(&url).await.expect("open");

    let pdf = session
        .print_to_pdf_with_options(PdfExportOptions {
            timeout_ms: 5_000,
            ..Default::default()
        })
        .await
        .expect("PDF export must complete");
    assert!(pdf.starts_with(b"%PDF-"), "export is not a PDF");
    let status = session
        .font_status()
        .await
        .expect("font status must be observable");
    assert_eq!(
        status.as_str(),
        Some("loaded"),
        "document.fonts must report loaded after the readiness wait"
    );
    let face_status = session
        .evaluate(
            "([...document.fonts].find(face => face.family.replace(/^['\\\"]|['\\\"]$/g, '').trim() === 'G') || {}).status || null",
        )
        .await
        .expect("face status must be observable");
    assert_eq!(
        face_status.as_str(),
        Some("loaded"),
        "the CSS face itself must load, not only the FontFaceSet"
    );
    let expected_font_name = system_font_with_name().map(|(_, name)| name).unwrap_or("");
    assert!(
        embeds_font_named(&pdf, expected_font_name),
        "PDF must embed the webfont {expected_font_name}"
    );
    session.shutdown().await;
}

/// Cross-origin CSS and signed font URLs must both survive font recovery.
///
/// Page JavaScript cannot read a cross-origin stylesheet's `cssRules`, and
/// changing a signed URL by appending a cache-buster makes the server reject
/// it. This test checks the exact signed request and the font embedded in the
/// generated PDF.
#[tokio::test]
async fn agent_default_pdf_recovers_cross_origin_signed_font() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let Some((font, expected_font_name)) = system_font_with_name() else {
        flashbrowse_cdp::test_support::skip("no system TTF available to serve as a signed webfont");
        return;
    };
    let (asset_port, font_hits) = spawn_signed_font_server(font);
    let html = format!(
        "<html><head><link rel='stylesheet' href='http://127.0.0.1:{asset_port}/style.css'>\
         <style>body{{font-family:SignedProbe,serif}}</style></head>\
         <body><p>Cross-origin signed font text</p></body></html>"
    );
    let page_port = spawn_server(html);
    let url = format!("http://127.0.0.1:{page_port}/");
    let mut session = BrowserSession::launch(SessionConfig {
        resource_policy: ResourcePolicy::AgentDefault,
        ..Default::default()
    })
    .await
    .expect("launch");
    session.open(&url).await.expect("open");

    assert_eq!(
        font_hits.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "agent-default must block the signed font during initial load"
    );
    let pdf = session
        .print_to_pdf_with_options(PdfExportOptions {
            timeout_ms: 5_000,
            ..Default::default()
        })
        .await
        .expect("PDF export");
    assert!(
        font_hits.load(std::sync::atomic::Ordering::SeqCst) > 0,
        "font recovery must request the exact signed URL"
    );
    let face_status = session
        .evaluate(
            "([...document.fonts].find(face => face.family.replace(/^['\\\"]|['\\\"]$/g, '').trim() === 'SignedProbe') || {}).status || null",
        )
        .await
        .expect("face status");
    assert_eq!(face_status.as_str(), Some("loaded"));
    assert!(
        embeds_font_named(&pdf, expected_font_name),
        "PDF must embed the recovered font {expected_font_name}"
    );
    session.shutdown().await;
}

/// Lazy-content preparation leaves the caller's viewport unchanged for PDF.
#[tokio::test]
async fn pdf_preserves_scroll_position() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let html = "<html><body><h1>Scroll</h1><div style='height:4000px'></div></body></html>";
    let port = spawn_server(html.to_string());
    let url = format!("http://127.0.0.1:{port}/");
    let mut session = BrowserSession::launch(SessionConfig::default())
        .await
        .expect("launch");
    session.open(&url).await.expect("open");
    session
        .evaluate("window.scrollTo(0, 1200)")
        .await
        .expect("scroll");
    let before = session
        .evaluate("window.scrollY")
        .await
        .expect("read scroll");
    let pdf = session
        .print_to_pdf_with_options(PdfExportOptions {
            timeout_ms: 5_000,
            ..Default::default()
        })
        .await
        .expect("PDF export");
    let after = session
        .evaluate("window.scrollY")
        .await
        .expect("read scroll");
    assert!(pdf.starts_with(b"%PDF-"));
    assert_eq!(after.as_f64(), before.as_f64(), "PDF changed scrollY");
    session.shutdown().await;
}

/// A document without an HTML body must still be printable, and its session
/// must remain usable after capture.
#[tokio::test]
async fn pdf_handles_standalone_svg_without_losing_session() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let port = spawn_server("<html><body><h1>placeholder</h1></body></html>".to_string());
    let url = format!("http://127.0.0.1:{port}/");
    let mut session = BrowserSession::launch(SessionConfig::default())
        .await
        .expect("launch");
    session.open(&url).await.expect("open");
    session
        .evaluate(
            "(() => { document.body.remove(); const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('width', '120'); svg.setAttribute('height', '60'); const text = document.createElementNS('http://www.w3.org/2000/svg', 'text'); text.setAttribute('x', '1'); text.setAttribute('y', '30'); text.textContent = 'SVG'; svg.append(text); document.documentElement.append(svg); return true; })()",
        )
        .await
        .expect("install standalone SVG document");
    assert!(session
        .evaluate("document.body === null")
        .await
        .unwrap()
        .as_bool()
        .unwrap_or(false));

    let pdf = session
        .print_to_pdf_with_options(PdfExportOptions {
            timeout_ms: 5_000,
            ..Default::default()
        })
        .await
        .expect("SVG PDF export");
    assert!(pdf.starts_with(b"%PDF-"));
    assert!(
        session
            .evaluate("1 + 1")
            .await
            .expect("session still connected")
            .as_i64()
            == Some(2)
    );
    session.shutdown().await;
}

/// The original public PDF options and method remain source-compatible.
#[tokio::test]
async fn legacy_pdf_options_still_export() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let mut session = BrowserSession::launch(SessionConfig::default())
        .await
        .expect("launch");
    session
        .open("data:text/html,<h1>Legacy PDF API</h1>")
        .await
        .expect("open");
    let pdf = session
        .print_to_pdf(PdfOptions {
            landscape: false,
            print_background: true,
            scale: 1.0,
        })
        .await
        .expect("legacy PDF export");
    assert!(pdf.starts_with(b"%PDF-"));
    session.shutdown().await;
}
