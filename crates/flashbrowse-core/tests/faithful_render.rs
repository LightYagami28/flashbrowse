//! Faithful-render preparation invariants (shared by screenshot and PDF).
//!
//! The blocklist lift is a session-wide mutation. These tests prove it is
//! always restored after a capture: a fresh image load attempted *after* a
//! screenshot or PDF must be blocked again, exactly as it was before.

use std::io::{BufRead, BufReader, Write};
use std::net::{Shutdown, TcpListener};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

mod common;

use flashbrowse_core::{
    BrowserSession, PdfExportOptions, ResourcePolicy, ScreenshotOptions, SessionConfig,
};

/// A 32x20 solid blue PNG.
const BLUE_PNG: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x20, 0x00, 0x00, 0x00, 0x14, 0x08, 0x02, 0x00, 0x00, 0x00, 0x63, 0xF3, 0xA8,
    0x18, 0x00, 0x00, 0x00, 0x1F, 0x49, 0x44, 0x41, 0x54, 0x78, 0xDA, 0x63, 0x60, 0x60, 0xF8, 0x4F,
    0x63, 0x34, 0x6A, 0xC1, 0xA8, 0x05, 0xA3, 0x16, 0x8C, 0x5A, 0x30, 0x6A, 0xC1, 0xA8, 0x05, 0xA3,
    0x16, 0x10, 0x81, 0x00, 0x9E, 0x77, 0x7D, 0x9F, 0xD9, 0x55, 0xDF, 0x6F, 0x00, 0x00, 0x00, 0x00,
    0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
];

/// A served page plus counters for the requests the server actually received.
struct Server {
    port: u16,
    font_hits: Arc<AtomicUsize>,
}

fn spawn_server_full(html: &'static str, font: Option<Vec<u8>>) -> Server {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let port = listener.local_addr().unwrap().port();
    let font_hits = Arc::new(AtomicUsize::new(0));
    let hits = Arc::clone(&font_hits);
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let font = font.clone();
            let hits = Arc::clone(&hits);
            std::thread::spawn(move || {
                let mut stream = stream;
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let mut path = String::from("/");
                if let Ok(cloned) = stream.try_clone() {
                    let mut reader = BufReader::new(cloned);
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 {
                        return;
                    }
                    if let Some(rest) = line.strip_prefix("GET ") {
                        path = rest.split_whitespace().next().unwrap_or("/").to_string();
                    }
                    while line != "\r\n" && line != "\n" {
                        line.clear();
                        if reader.read_line(&mut line).unwrap_or(0) == 0 {
                            break;
                        }
                    }
                }
                let (body, ctype): (Vec<u8>, &str) = if path.starts_with("/p.png") {
                    (BLUE_PNG.to_vec(), "image/png")
                } else if path.starts_with("/gate.ttf") {
                    // Count every font request, including cache-busted retries.
                    hits.fetch_add(1, Ordering::SeqCst);
                    match font.clone() {
                        Some(f) => (f, "font/ttf"),
                        None => (Vec::new(), "font/ttf"),
                    }
                } else {
                    (html.as_bytes().to_vec(), "text/html")
                };
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(head.as_bytes());
                let _ = stream.write_all(&body);
                let _ = stream.flush();
                let _ = stream.shutdown(Shutdown::Write);
            });
        }
    });
    Server { port, font_hits }
}

fn spawn_server(html: &'static str) -> u16 {
    spawn_server_full(html, None).port
}

/// The webfont the fixtures declare. Served from a real TTF so Chrome can
/// actually load it; the test asserts on the server's request count, so it
/// does not depend on which glyphs the font contains.
fn system_ttf() -> Option<Vec<u8>> {
    const CANDIDATES: &[&str] = &[
        "/usr/share/fonts/liberation/LiberationSans-Regular.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/TTF/DejaVuSans.ttf",
        "/Library/Fonts/Arial.ttf",
        "/System/Library/Fonts/Supplemental/Arial.ttf",
        "C:/Windows/Fonts/arial.ttf",
    ];
    CANDIDATES.iter().find_map(|p| std::fs::read(p).ok())
}

/// A page whose text uses a webfont. Under `agent-default` the font request is
/// blocked during load, so the face ends up in the `error` state.
const FONT_HTML: &str = "<html><head><style>\
@font-face{font-family:Gate;src:url('/gate.ttf') format('truetype')}\
body{font-family:Gate,serif}</style></head>\
<body><p>Font gated text</p></body></html>";

/// Load a fresh `<img>` (cache-busted) and resolve to its `naturalWidth`
/// after a short delay. Under a lifted blocklist the image loads
/// (`naturalWidth > 0`); under the restored agent-default policy the request
/// is blocked, so it stays 0.
async fn fresh_image_loads(session: &BrowserSession, url: &str) -> bool {
    // Kick off the load and poll a sentinel it sets: `evaluate` does not await
    // promises, so a returned Promise would be useless here.
    // The image must be retained on `window`: a local `Image` is garbage
    // collected after the function returns, which cancels the load and fires
    // `onerror` immediately.
    let sentinel = format!(
        r#"(function() {{
          window.__fbProbe = null;
          const img = new Image();
          window.__fbImg = img;
          img.onload = () => {{ window.__fbProbe = img.naturalWidth > 0; }};
          img.onerror = () => {{ window.__fbProbe = false; }};
          img.src = {url:?};
          return null;
        }})()"#
    );
    let _ = session.evaluate(&sentinel).await;
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(75)).await;
        let v = session
            .evaluate("window.__fbProbe")
            .await
            .unwrap_or(serde_json::Value::Null);
        if let Some(b) = v.as_bool() {
            return b;
        }
    }
    false
}

const HTML: &str =
    "<html><body><h1>Shot</h1><img src=\"/p.png\" alt=\"p\"><p>tail</p></body></html>";

/// After a screenshot under `agent-default`, a fresh image request must be
/// blocked again (the lift was restored), and the pre-lift baseline must be
/// the same: blocked.
#[tokio::test]
async fn screenshot_lift_is_restored() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let port = spawn_server(HTML);
    let page = format!("http://127.0.0.1:{port}/");
    let mut session = BrowserSession::launch(SessionConfig {
        resource_policy: ResourcePolicy::AgentDefault,
        ..Default::default()
    })
    .await
    .expect("launch");
    session.open(&page).await.expect("open");

    // Baseline: under agent-default the image is blocked.
    let before = fresh_image_loads(&session, &format!("/p.png?base={port}")).await;
    assert!(
        !before,
        "agent-default must block a fresh image load (baseline)"
    );

    session
        .screenshot(ScreenshotOptions {
            timeout_ms: 3_000,
            ..Default::default()
        })
        .await
        .expect("screenshot");

    // After the screenshot the blocklist must be restored.
    let after = fresh_image_loads(&session, &format!("/p.png?after={port}")).await;
    assert!(
        !after,
        "the screenshot left the blocklist lifted: a fresh image still loads"
    );
    session.shutdown().await;
}

/// Same invariant for PDF export.
#[tokio::test]
async fn pdf_lift_is_restored() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let port = spawn_server(HTML);
    let page = format!("http://127.0.0.1:{port}/");
    let mut session = BrowserSession::launch(SessionConfig {
        resource_policy: ResourcePolicy::AgentDefault,
        ..Default::default()
    })
    .await
    .expect("launch");
    session.open(&page).await.expect("open");

    session
        .print_to_pdf_with_options(PdfExportOptions {
            timeout_ms: 3_000,
            ..Default::default()
        })
        .await
        .expect("pdf");

    let after = fresh_image_loads(&session, &format!("/p.png?after={port}")).await;
    assert!(
        !after,
        "the PDF export left the blocklist lifted: a fresh image still loads"
    );
    session.shutdown().await;
}

/// True when the page's `@font-face` is unusable, i.e. the load failed and
/// Chrome will render the fallback. This is the state a blocked font request
/// leaves behind, and the state the re-request must clear.
async fn face_errored(session: &BrowserSession) -> bool {
    let value = session
        .evaluate(
            "(function(){const f=[...document.fonts];\
             if(f.length===0) return null;\
             return f.some(x=>x.status!=='loaded');})()",
        )
        .await
        .unwrap_or(serde_json::Value::Null);
    value.as_bool().unwrap_or(false)
}

/// The headline font bug: under `agent-default` the webfont is blocked at load,
/// and the capture must re-issue the request. Asserting on the **server's**
/// request count cannot pass vacuously: a no-op re-request leaves the count at
/// zero, which is exactly what the old `FontFace.load()` implementation did
/// (a CSS-declared face exposes no `src`, so `load()` had nothing to fetch).
#[tokio::test]
async fn agent_default_capture_reissues_blocked_font_requests() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let Some(ttf) = system_ttf() else {
        flashbrowse_cdp::test_support::skip("no system TTF available to serve as a webfont");
        return;
    };

    for use_pdf in [false, true] {
        let server = spawn_server_full(FONT_HTML, Some(ttf.clone()));
        let page = format!("http://127.0.0.1:{}/", server.port);
        let mut session = BrowserSession::launch(SessionConfig {
            resource_policy: ResourcePolicy::AgentDefault,
            ..Default::default()
        })
        .await
        .expect("launch");
        session.open(&page).await.expect("open");

        // Precondition: the load was blocked, so the face is unusable and the
        // server has seen no font request yet.
        assert!(
            face_errored(&session).await,
            "fixture precondition: the font must be blocked under agent-default"
        );
        assert_eq!(
            server.font_hits.load(Ordering::SeqCst),
            0,
            "fixture precondition: no font request should reach the server while blocked"
        );

        if use_pdf {
            session
                .print_to_pdf_with_options(PdfExportOptions {
                    timeout_ms: 3_000,
                    ..Default::default()
                })
                .await
                .expect("pdf");
        } else {
            session
                .screenshot(ScreenshotOptions {
                    timeout_ms: 3_000,
                    ..Default::default()
                })
                .await
                .expect("screenshot");
        }

        let hits = server.font_hits.load(Ordering::SeqCst);
        assert!(
            hits > 0,
            "an agent-default {} must re-request the blocked webfont, \
             but the server received {hits} font requests",
            if use_pdf { "PDF export" } else { "screenshot" }
        );
        session.shutdown().await;
    }
}

/// Control for the font test: under `full-render` nothing is blocked, so the
/// font loads during the initial page load and the server sees exactly that
/// request. This proves the counter works and that the blocked case above is
/// measuring the re-request, not an unrelated fetch.
#[tokio::test]
async fn full_render_font_loads_during_page_load() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let Some(ttf) = system_ttf() else {
        flashbrowse_cdp::test_support::skip("no system TTF available to serve as a webfont");
        return;
    };
    let server = spawn_server_full(FONT_HTML, Some(ttf));
    let page = format!("http://127.0.0.1:{}/", server.port);
    let mut session = BrowserSession::launch(SessionConfig {
        resource_policy: ResourcePolicy::FullRender,
        ..Default::default()
    })
    .await
    .expect("launch");
    session.open(&page).await.expect("open");

    assert!(
        !face_errored(&session).await,
        "full-render must load the webfont, so no face stays in error"
    );
    assert!(
        server.font_hits.load(Ordering::SeqCst) > 0,
        "full-render must have fetched the webfont during page load"
    );
    session.shutdown().await;
}

/// Sanity: the probe must return `true` when the image is NOT blocked, so the
/// restore assertions above are not vacuous.
#[tokio::test]
async fn probe_detects_an_unblocked_image() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let port = spawn_server(HTML);
    let page = format!("http://127.0.0.1:{port}/");
    let mut session = BrowserSession::launch(SessionConfig {
        resource_policy: ResourcePolicy::FullRender,
        ..Default::default()
    })
    .await
    .expect("launch");
    session.open(&page).await.expect("open");
    let loaded = fresh_image_loads(&session, &format!("/p.png?ok={port}")).await;
    assert!(loaded, "full-render must allow a fresh image load");
    session.shutdown().await;
}
