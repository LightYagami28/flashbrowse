//! Transport-level fault injection.
//!
//! The pipe transport already has unit coverage for reader and writer panics
//! (`src/transport/tests.rs`). These tests cover the three faults that only
//! show up against a real endpoint or a real browser:
//!
//!   * a call that is never answered must fail with `CdpError::Timeout` after
//!     `CALL_TIMEOUT` instead of hanging forever;
//!   * an oversized WebSocket frame and a close frame must fail the pending
//!     calls and mark the client dead, because the pipe path is the only one
//!     that has an oversize test today;
//!   * killing the browser must fail in-flight calls with
//!     `CdpError::Disconnected` and make later calls fail immediately.

use std::time::Duration;

use flashbrowse_cdp::{CdpClient, CdpError};
// Only the unix-gated browser-kill test below launches a browser.
#[cfg(unix)]
use flashbrowse_cdp::{protocol::target, LaunchOptions};

/// A call that is never answered must time out rather than hang.
///
/// The wait is real. `CdpClient::send` runs on the crate's own global runtime,
/// so its `tokio::time::timeout` binds to that runtime's clock and a paused
/// test clock would not apply to it. Asserting the elapsed time is what makes
/// this an honest test of the 15 s `CALL_TIMEOUT` instead of a test of the
/// harness.
#[cfg(unix)]
#[tokio::test]
async fn a_call_that_is_never_answered_times_out() {
    // Two duplex pairs stand in for the two pipe directions: what the client
    // writes arrives on `peer_read`, and what the peer writes arrives on
    // `client_read`. The peer is kept alive but never answers.
    let (client_write, peer_read) = tokio::io::duplex(64 * 1024);
    let (peer_write, client_read) = tokio::io::duplex(64 * 1024);
    let _keep_alive = (peer_read, peer_write);
    let client = CdpClient::connect_pipe(client_read, client_write)
        .await
        .expect("connect over a pipe");

    let started = std::time::Instant::now();
    let error = client
        .send(None, "Browser.getVersion", serde_json::json!({}))
        .await
        .expect_err("a call with no answer must fail");
    let elapsed = started.elapsed();
    assert!(
        matches!(error, CdpError::Timeout { ref method } if method == "Browser.getVersion"),
        "expected a timeout for Browser.getVersion, got {error:?}"
    );
    assert!(
        elapsed >= Duration::from_secs(14),
        "the call returned in {elapsed:?}, which is not the 15 s CALL_TIMEOUT"
    );
    assert!(
        elapsed < Duration::from_secs(30),
        "the call took {elapsed:?}, far past the 15 s CALL_TIMEOUT"
    );
    client.shutdown();
}

/// An oversized frame must fail the pending call and mark the client dead.
#[tokio::test]
async fn an_oversized_websocket_frame_fails_the_pending_call() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("addr");
    let server = tokio::spawn(async move {
        use futures_util::SinkExt;
        let (stream, _) = listener.accept().await.expect("accept");
        let mut ws = tokio_tungstenite::accept_async(stream)
            .await
            .expect("handshake");
        // One frame past the 32 MiB limit.
        let payload = "x".repeat(33 * 1024 * 1024);
        let _ = ws
            .send(tokio_tungstenite::tungstenite::Message::Text(payload))
            .await;
        // Hold the connection open so the client decides what to do.
        tokio::time::sleep(Duration::from_secs(5)).await;
    });

    let client = CdpClient::connect(&format!("ws://{addr}"))
        .await
        .expect("connect");
    let error = client
        .send(None, "Browser.getVersion", serde_json::json!({}))
        .await
        .expect_err("an oversized frame must fail the call");
    let message = error.to_string();
    assert!(
        message.contains("byte limit") || matches!(error, CdpError::Disconnected { .. }),
        "expected an oversize or disconnect failure, got {error:?}"
    );
    assert!(
        !client.is_connected(),
        "an oversized frame must mark the client dead"
    );
    let again = client
        .send(None, "Browser.getVersion", serde_json::json!({}))
        .await
        .expect_err("a dead client must fail immediately");
    assert!(
        matches!(again, CdpError::Disconnected { .. }),
        "expected an immediate disconnect, got {again:?}"
    );
    client.shutdown();
    server.abort();
}

/// A close frame must fail the pending call and mark the client dead.
#[tokio::test]
async fn a_websocket_close_frame_fails_the_pending_call() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("addr");
    let server = tokio::spawn(async move {
        use futures_util::SinkExt;
        let (stream, _) = listener.accept().await.expect("accept");
        let mut ws = tokio_tungstenite::accept_async(stream)
            .await
            .expect("handshake");
        let _ = ws
            .send(tokio_tungstenite::tungstenite::Message::Close(None))
            .await;
    });

    let client = CdpClient::connect(&format!("ws://{addr}"))
        .await
        .expect("connect");
    let error = client
        .send(None, "Browser.getVersion", serde_json::json!({}))
        .await
        .expect_err("a close frame must fail the call");
    assert!(
        matches!(error, CdpError::Disconnected { .. }),
        "expected a disconnect, got {error:?}"
    );
    assert!(!client.is_connected());
    client.shutdown();
    server.abort();
}

/// Killing the browser must fail an in-flight call instead of hanging until the
/// 15 s timeout, and later calls must fail immediately.
#[cfg(unix)]
#[tokio::test]
async fn killing_the_browser_fails_in_flight_calls() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let mut chrome = flashbrowse_cdp::launch_chrome(LaunchOptions::default())
        .await
        .expect("launch chrome");
    let pid = chrome.pid().expect("a launched browser has a pid");
    let client = CdpClient::connect_chrome(&mut chrome)
        .await
        .expect("connect");
    let created = target::create_target(&client, "about:blank")
        .await
        .expect("createTarget");
    let attached = target::attach_to_target(&client, &created.target_id)
        .await
        .expect("attachToTarget");
    let session_id = attached.session_id.clone();

    // A promise that never settles keeps the call in flight.
    let call = flashbrowse_cdp::protocol::runtime::evaluate_awaiting_promise(
        &client,
        &session_id,
        "new Promise(function () {})",
    );
    tokio::pin!(call);

    // Drive the call so the request really is on the wire, then kill the
    // browser while it is still pending. Polling first is what makes this an
    // in-flight test rather than a call-after-kill test.
    tokio::select! {
        result = &mut call => panic!("the call resolved before the browser was killed: {result:?}"),
        _ = tokio::time::sleep(Duration::from_millis(300)) => {}
    }
    let killed = std::process::Command::new("kill")
        .args(["-KILL", &pid.to_string()])
        .status()
        .expect("kill the browser");
    assert!(
        killed.success(),
        "kill must succeed; the browser may have exited on its own before the test could kill it"
    );

    let outcome = tokio::time::timeout(Duration::from_secs(10), &mut call)
        .await
        .expect("the in-flight call must resolve, not hang");
    let error = outcome.expect_err("a killed browser must fail the call");
    assert!(
        matches!(error, CdpError::Disconnected { .. }),
        "expected a disconnect, got {error:?}"
    );
    assert!(
        !client.is_connected(),
        "a killed browser must mark the client dead"
    );

    let again = client
        .send(Some(&session_id), "Runtime.evaluate", serde_json::json!({}))
        .await
        .expect_err("a dead client must fail immediately");
    assert!(
        matches!(again, CdpError::Disconnected { .. }),
        "expected an immediate disconnect, got {again:?}"
    );

    client.shutdown();
    chrome.shutdown().await;
}
