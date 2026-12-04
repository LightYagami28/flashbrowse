//! Validation and behavior tests for the v1.6.0 `browser_pdf` parameters.
//!
//! Covers the new paper size, margin, `prefer_css_page_size`, and timeout
//! fields: valid values produce a PDF, invalid values are rejected as
//! `InvalidParams` (-32602) rather than silently coerced.

use std::io::{BufRead, BufReader as StdBufReader, Write};
use std::net::{Shutdown, TcpListener};
use std::time::Duration;

use flashbrowse_core::SessionConfig;
use flashbrowse_mcp::server::serve;
use serde_json::Value;
use tokio::io::{duplex, AsyncBufReadExt, AsyncWriteExt, BufReader};

async fn roundtrip<W, R>(client_out: &mut W, client_lines: &mut R, frame: Value) -> Value
where
    W: AsyncWriteExt + Unpin,
    R: AsyncBufReadExt + Unpin,
{
    client_out
        .write_all(frame.to_string().as_bytes())
        .await
        .unwrap();
    client_out.write_all(b"\n").await.unwrap();
    client_out.flush().await.unwrap();
    let mut line = String::new();
    client_lines.read_line(&mut line).await.unwrap();
    serde_json::from_str(line.trim()).expect("pure JSON stdout")
}

fn tool_text(resp: &Value) -> String {
    resp.get("result")
        .and_then(|r| r.get("content"))
        .and_then(|c| c.as_array())
        .and_then(|a| a.first())
        .and_then(|c| c.get("text"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

fn assert_tool_ok(resp: &Value) {
    assert!(resp.get("error").is_none(), "JSON-RPC error: {resp}");
    let is_error = resp
        .get("result")
        .and_then(|r| r.get("isError"))
        .and_then(|v| v.as_bool());
    assert_ne!(
        is_error,
        Some(true),
        "tool returned isError: {}",
        tool_text(resp)
    );
}

/// Minimal HTML server serving the same body for any path.
fn spawn_html_server(html: &'static str) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            std::thread::spawn(move || {
                let mut stream = stream;
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                if let Ok(cloned) = stream.try_clone() {
                    let mut reader = StdBufReader::new(cloned);
                    let mut line = String::new();
                    while reader.read_line(&mut line).unwrap_or(0) > 0 {
                        if line == "\r\n" || line == "\n" {
                            break;
                        }
                        line.clear();
                    }
                }
                let body = html;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
                let _ = stream.shutdown(Shutdown::Write);
            });
        }
    });
    port
}

async fn init_mcp_with_config(
    config: SessionConfig,
) -> (
    tokio::io::DuplexStream,
    BufReader<tokio::io::DuplexStream>,
    tokio::task::JoinHandle<()>,
) {
    let (server_in, mut client_out) = duplex(1024 * 1024);
    let (server_out, client_in) = duplex(1024 * 1024);
    let mut client_lines = BufReader::new(client_in);
    let server = tokio::spawn(async move {
        serve(server_in, server_out, config).await.expect("serve");
    });
    let init = roundtrip(
        &mut client_out,
        &mut client_lines,
        serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}),
    )
    .await;
    assert!(init.get("error").is_none(), "init failed: {init}");
    (client_out, client_lines, server)
}

#[tokio::test]
async fn browser_pdf_parameter_validation_and_export() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }

    let port = spawn_html_server("<html><body><h1>Receipt</h1><p>TOTAL 42.00</p></body></html>");
    let url = format!("http://127.0.0.1:{port}/");

    let root = std::env::temp_dir().join(format!("flashbrowse-v16-pdf-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    let cfg = SessionConfig {
        mcp_file_root: Some(root.clone()),
        ..Default::default()
    };
    let (mut out, mut lines, server) = init_mcp_with_config(cfg).await;

    let open = roundtrip(
        &mut out,
        &mut lines,
        serde_json::json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"browser_open","arguments":{"url":url}}}),
    )
    .await;
    assert_tool_ok(&open);

    // --- invalid values must be InvalidParams (-32602) --------------------
    for (id, args, label) in [
        (
            10,
            serde_json::json!({"name":"badw","paper_width":0}),
            "paper_width=0",
        ),
        (
            11,
            serde_json::json!({"name":"badh","paper_height":-1}),
            "paper_height=-1",
        ),
        (
            12,
            serde_json::json!({"name":"badmt","margin_top":-0.5}),
            "margin_top=-0.5",
        ),
        (
            13,
            serde_json::json!({"name":"badml","margin_left":-2}),
            "margin_left=-2",
        ),
        (
            14,
            serde_json::json!({"name":"badpw","paper_width":"wide"}),
            "paper_width=string",
        ),
        (
            15,
            serde_json::json!({"name":"badcs","prefer_css_page_size":"yes"}),
            "prefer_css_page_size=string",
        ),
    ] {
        let resp = roundtrip(
            &mut out,
            &mut lines,
            serde_json::json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{"name":"browser_pdf","arguments":args}}),
        )
        .await;
        assert_eq!(
            resp["error"]["code"], -32602,
            "{label} should be rejected as InvalidParams: {resp}"
        );
    }

    // Scale bound is shared with Chromium's own limit.
    let bad_scale = roundtrip(
        &mut out,
        &mut lines,
        serde_json::json!({"jsonrpc":"2.0","id":16,"method":"tools/call","params":{"name":"browser_pdf","arguments":{"name":"badscale","scale":3.0}}}),
    )
    .await;
    assert_eq!(bad_scale["error"]["code"], -32602);

    // --- valid custom geometry produces a real PDF ------------------------
    let ok = roundtrip(
        &mut out,
        &mut lines,
        serde_json::json!({"jsonrpc":"2.0","id":20,"method":"tools/call","params":{"name":"browser_pdf","arguments":{"name":"receipt","paper_width":4.0,"paper_height":6.0,"margin_top":0.1,"margin_right":0.1,"margin_bottom":0.1,"margin_left":0.1,"prefer_css_page_size":false,"timeout_ms":5000}}}),
    )
    .await;
    assert_tool_ok(&ok);
    let meta: Value = serde_json::from_str(&tool_text(&ok)).expect("pdf JSON");
    let path = std::path::PathBuf::from(meta["path"].as_str().expect("pdf path"));
    let bytes = std::fs::read(&path).expect("read pdf");
    assert!(bytes.starts_with(b"%PDF-"), "not a PDF: {path:?}");

    // `prefer_css_page_size` with a CSS `@page` size must also export.
    let ok_css = roundtrip(
        &mut out,
        &mut lines,
        serde_json::json!({"jsonrpc":"2.0","id":21,"method":"tools/call","params":{"name":"browser_pdf","arguments":{"name":"csspage","prefer_css_page_size":true}}}),
    )
    .await;
    assert_tool_ok(&ok_css);

    drop(out);
    drop(lines);
    server.await.expect("MCP server");
    let _ = std::fs::remove_dir_all(root);
}
