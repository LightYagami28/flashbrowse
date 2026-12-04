//! `bench` had no test at all: its `EngineSessionConfig` signature change and
//! its row output were covered by nothing.
//!
//! This locks the contract a script or an agent reads: a header, one row per
//! URL with raw and AX token counts, a reduction percentage, a startup line,
//! and a `FAIL:` line for a target that could not be opened. `bench` returns
//! `Ok` even when a row fails, so the exit status proves nothing about the row
//! and the assertions are on the text.

use std::process::Command;

/// Serves one small page for any path. Drains the request head before
/// responding, matching the other integration tests: without draining, Chrome
/// can see the response before it has finished writing the request and the
/// connection stalls on some platforms.
fn spawn_html_server() -> u16 {
    use std::io::{BufRead, BufReader, Write};
    use std::net::{Shutdown, TcpListener};
    use std::time::Duration;
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            std::thread::spawn(move || {
                let mut stream = stream;
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                if let Ok(cloned) = stream.try_clone() {
                    let mut reader = BufReader::new(cloned);
                    let mut line = String::new();
                    while reader.read_line(&mut line).unwrap_or(0) > 0 {
                        if line == "\r\n" || line == "\n" {
                            break;
                        }
                        line.clear();
                    }
                }
                let body = "<html><body><main><section><h1>Deep</h1>\
<p>Inner paragraph text</p></section></main></body></html>";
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

#[test]
fn bench_prints_a_row_with_token_counts_and_a_reduction() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let bin = env!("CARGO_BIN_EXE_flashbrowse");
    let port = spawn_html_server();
    let url = format!("http://127.0.0.1:{port}/");

    let out = Command::new(bin)
        .args(["bench", &url])
        .output()
        .expect("run flashbrowse bench");
    let text = String::from_utf8_lossy(&out.stdout);
    let err = String::from_utf8_lossy(&out.stderr);

    assert!(
        out.status.success(),
        "bench exited non-zero:\nstdout:\n{text}\nstderr:\n{err}"
    );
    assert!(text.contains("Raw HTML"), "missing header:\n{text}");
    assert!(text.contains("AXTree"), "missing header:\n{text}");
    assert!(
        text.contains("127.0.0.1"),
        "the row must name the target:\n{text}"
    );
    assert!(
        !text.contains("FAIL:"),
        "the row must not report a failure:\n{text}\nstderr:\n{err}"
    );
    assert!(
        text.contains("reduction"),
        "a row with both token counts reports a reduction:\n{text}"
    );
    assert!(
        text.contains("browser startup"),
        "the row reports browser startup:\n{text}"
    );
}
