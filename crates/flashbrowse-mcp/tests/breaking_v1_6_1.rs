//! End-to-end `browser_act {action: "select"}` regression test.
//!
//! This exercises the whole path an agent uses: MCP framing, `browser_act`
//! dispatch, `DOM.resolveNode`, and the `Runtime.callFunctionOn` wire shape.
//! The v1.6.0 defect was in that last hop, so a core-level test alone would not
//! have proven the agent-visible behaviour; this asserts the DOM value after
//! the call, because a returned tree is not evidence the option changed.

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
    assert_ne!(
        resp.get("result")
            .and_then(|r| r.get("isError"))
            .and_then(|v| v.as_bool()),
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

async fn init_mcp(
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

/// The combobox's `action_id` from the rendered tree.
fn combobox_id(tree: &str) -> u32 {
    tree.lines()
        .find_map(|line| {
            let line = line.trim_start();
            if !line.contains("Combobox") {
                return None;
            }
            let start = line.find('[')? + 1;
            let end = line[start..].find(']')? + start;
            line[start..end].parse().ok()
        })
        .expect("the fixture must expose a numbered Combobox")
}

const SELECT_HTML: &str = "<html><body><select id=\"country\">\
<option value=\"fr\">France</option>\
<option value=\"jp\" selected>Japan</option>\
</select></body></html>";

/// `browser_act select` changes the option, by visible text and by value.
#[tokio::test]
async fn browser_act_select_changes_the_option_through_mcp() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let port = spawn_html_server(SELECT_HTML);
    let url = format!("http://127.0.0.1:{port}/");
    let (mut out, mut lines, server) = init_mcp(SessionConfig::default()).await;

    let open = roundtrip(
        &mut out,
        &mut lines,
        serde_json::json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{
            "name":"browser_open","arguments":{"url":url}}}),
    )
    .await;
    assert_tool_ok(&open);
    let id = combobox_id(&tool_text(&open));

    // Precondition: Japan is selected, so a pass cannot be a no-op.
    let before = roundtrip(
        &mut out,
        &mut lines,
        serde_json::json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{
            "name":"browser_evaluate","arguments":{"expression":"document.getElementById('country').value"}}}),
    )
    .await;
    assert_tool_ok(&before);
    assert!(
        tool_text(&before).contains("jp"),
        "fixture precondition: expected jp, got {}",
        tool_text(&before)
    );

    // Select by visible text, the documented agent path.
    let select = roundtrip(
        &mut out,
        &mut lines,
        serde_json::json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{
            "name":"browser_act","arguments":{"action":"select","action_id":id,"value":"France"}}}),
    )
    .await;
    assert_tool_ok(&select);

    // Read the value back: the tree alone does not prove the change.
    let after = roundtrip(
        &mut out,
        &mut lines,
        serde_json::json!({"jsonrpc":"2.0","id":5,"method":"tools/call","params":{
            "name":"browser_evaluate","arguments":{"expression":"document.getElementById('country').value"}}}),
    )
    .await;
    assert_tool_ok(&after);
    assert!(
        tool_text(&after).contains("fr"),
        "browser_act select must change the value to fr, got {}",
        tool_text(&after)
    );

    server.abort();
}

/// Selecting by option value works too (the contract says text or value).
#[tokio::test]
async fn browser_act_select_by_value_through_mcp() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let port = spawn_html_server(SELECT_HTML);
    let url = format!("http://127.0.0.1:{port}/");
    let (mut out, mut lines, server) = init_mcp(SessionConfig::default()).await;

    let open = roundtrip(
        &mut out,
        &mut lines,
        serde_json::json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{
            "name":"browser_open","arguments":{"url":url}}}),
    )
    .await;
    assert_tool_ok(&open);
    let id = combobox_id(&tool_text(&open));

    let select = roundtrip(
        &mut out,
        &mut lines,
        serde_json::json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{
            "name":"browser_act","arguments":{"action":"select","action_id":id,"value":"fr"}}}),
    )
    .await;
    assert_tool_ok(&select);

    let after = roundtrip(
        &mut out,
        &mut lines,
        serde_json::json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{
            "name":"browser_evaluate","arguments":{"expression":"document.getElementById('country').value"}}}),
    )
    .await;
    assert_tool_ok(&after);
    assert!(
        tool_text(&after).contains("fr"),
        "selecting by value must work, got {}",
        tool_text(&after)
    );

    server.abort();
}
