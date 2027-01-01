//! Stdio transport loop (newline-delimited JSON-RPC 2.0).
//!
//! Strict stdout discipline: stdout is pure JSON-RPC, one line per frame.
//! All `tracing` output goes to stderr (initialized by `serve_stdio`, not
//! here, so in-process tests can install their own subscriber).

use std::sync::Arc;

use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::Mutex;

use flashbrowse_core::SessionConfig;

use crate::protocol::{
    negotiate, JsonRpcError, JsonRpcErrorResponse, JsonRpcRequest, JsonRpcResult, McpError,
};
use crate::tools;

fn request_id(req: &JsonRpcRequest) -> Value {
    req.id.clone().unwrap_or(Value::Null)
}

async fn write_error<W>(
    writer: &mut W,
    id: Value,
    code: i64,
    message: String,
) -> Result<(), McpError>
where
    W: tokio::io::AsyncWrite + Unpin,
{
    let resp = JsonRpcErrorResponse {
        jsonrpc: "2.0".to_string(),
        id,
        error: JsonRpcError::new(code, message),
    };
    write_frame(writer, &resp).await
}

async fn write_result<W>(writer: &mut W, id: Value, result: Value) -> Result<(), McpError>
where
    W: tokio::io::AsyncWrite + Unpin,
{
    let resp = JsonRpcResult {
        jsonrpc: "2.0".to_string(),
        id,
        result,
    };
    write_frame(writer, &resp).await
}

fn parse_request(trimmed: &str) -> Result<JsonRpcRequest, JsonRpcErrorResponse> {
    serde_json::from_str(trimmed).map_err(|_| JsonRpcErrorResponse {
        jsonrpc: "2.0".to_string(),
        id: Value::Null,
        error: JsonRpcError::new(-32700, "Parse error".to_string()),
    })
}

fn validate_version(req: &JsonRpcRequest) -> Result<(), String> {
    if let Some(tag) = req.jsonrpc.as_deref() {
        if tag != "2.0" {
            return Err("Invalid Request: jsonrpc must be \"2.0\"".to_string());
        }
    }
    Ok(())
}

async fn handle_initialize<W>(req: &JsonRpcRequest, writer: &mut W) -> Result<(), McpError>
where
    W: tokio::io::AsyncWrite + Unpin,
{
    if req.is_notification() {
        return Ok(());
    }
    let client_version = req
        .params
        .as_ref()
        .and_then(|p| p.get("protocolVersion"))
        .and_then(|v| v.as_str());
    let version = negotiate(client_version);
    let result = serde_json::json!({
        "protocolVersion": version,
        "capabilities": {"tools": {}},
        "serverInfo": {"name": "flashbrowse", "version": env!("CARGO_PKG_VERSION")}
    });
    write_result(writer, request_id(req), result).await
}

async fn handle_tools_list<W>(req: &JsonRpcRequest, writer: &mut W) -> Result<(), McpError>
where
    W: tokio::io::AsyncWrite + Unpin,
{
    if req.is_notification() {
        return Ok(());
    }
    let result = serde_json::json!({"tools": tools::tool_definitions()});
    write_result(writer, request_id(req), result).await
}

async fn handle_tools_call<W>(
    req: &JsonRpcRequest,
    writer: &mut W,
    handle: &tools::SessionHandle,
    config: &SessionConfig,
) -> Result<(), McpError>
where
    W: tokio::io::AsyncWrite + Unpin,
{
    if req.is_notification() {
        return Ok(());
    }
    let id = request_id(req);
    let Some(params) = req.params.clone() else {
        return write_error(writer, id, -32602, "tools/call missing params".to_string()).await;
    };
    let Some(name) = params
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::to_string)
    else {
        return write_error(writer, id, -32602, "tools/call missing 'name'".to_string()).await;
    };
    let arguments = params
        .get("arguments")
        .cloned()
        .unwrap_or(serde_json::json!({}));
    let result = tokio::time::timeout(
        std::time::Duration::from_secs(120),
        tools::call_tool(&name, &arguments, handle, config),
    )
    .await;
    let result = match result {
        Err(_) => return write_error(writer, id, -32603, "tools/call timed out".to_string()).await,
        Ok(r) => r,
    };
    match result {
        Ok(tr) => write_result(writer, id, serde_json::to_value(tr)?).await,
        Err(McpError::InvalidParams(msg)) => write_error(writer, id, -32602, msg).await,
        Err(e) => write_error(writer, id, -32603, e.to_string()).await,
    }
}

async fn reject_uninitialized<W>(req: &JsonRpcRequest, writer: &mut W) -> Result<(), McpError>
where
    W: tokio::io::AsyncWrite + Unpin,
{
    write_error(
        writer,
        request_id(req),
        -32002,
        "Server not initialized".to_string(),
    )
    .await
}

async fn dispatch_method<W>(
    req: &JsonRpcRequest,
    writer: &mut W,
    handle: &tools::SessionHandle,
    config: &SessionConfig,
    initialized: &mut bool,
) -> Result<(), McpError>
where
    W: tokio::io::AsyncWrite + Unpin,
{
    match req.method.as_str() {
        "initialize" => {
            handle_initialize(req, writer).await?;
            if !req.is_notification() {
                *initialized = true;
            }
            Ok(())
        }
        "notifications/initialized" => {
            *initialized = true;
            Ok(())
        }
        "ping" => {
            if req.is_notification() {
                return Ok(());
            }
            write_result(writer, request_id(req), Value::Null).await
        }
        "tools/list" => handle_tools_list(req, writer).await,
        "tools/call" => handle_tools_call(req, writer, handle, config).await,
        "notifications/cancelled" => Ok(()),
        other => {
            if req.is_notification() {
                return Ok(());
            }
            write_error(
                writer,
                request_id(req),
                -32601,
                format!("Method not found: {other}"),
            )
            .await
        }
    }
}

async fn dispatch_request<W>(
    req: JsonRpcRequest,
    writer: &mut W,
    handle: &tools::SessionHandle,
    config: &SessionConfig,
    initialized: &mut bool,
) -> Result<(), McpError>
where
    W: tokio::io::AsyncWrite + Unpin,
{
    if let Err(msg) = validate_version(&req) {
        if !req.is_notification() {
            write_error(writer, request_id(&req), -32600, msg).await?;
        }
        return Ok(());
    }
    let needs_init = matches!(req.method.as_str(), "tools/list" | "tools/call");
    if needs_init && !*initialized {
        return reject_uninitialized(&req, writer).await;
    }
    dispatch_method(&req, writer, handle, config, initialized).await
}

async fn handle_line<W>(
    line: &str,
    writer: &mut W,
    handle: &tools::SessionHandle,
    config: &SessionConfig,
    initialized: &mut bool,
) -> Result<(), McpError>
where
    W: tokio::io::AsyncWrite + Unpin,
{
    const MAX_LINE: usize = 1024 * 1024;
    if line.len() > MAX_LINE {
        return write_error(
            writer,
            Value::Null,
            -32700,
            "Parse error: line too large".to_string(),
        )
        .await;
    }
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let req = match parse_request(trimmed) {
        Ok(r) => r,
        Err(resp) => return write_frame(writer, &resp).await,
    };
    dispatch_request(req, writer, handle, config, initialized).await
}

/// Generic serve loop over any `AsyncRead` stdin / `AsyncWrite` stdout.
///
/// This shape lets integration tests drive the server over in-memory pipes
/// without spawning a binary (see `tests/mcp_stdio_e2e.rs`).
pub async fn serve<R, W>(reader: R, writer: W, config: SessionConfig) -> Result<(), McpError>
where
    R: tokio::io::AsyncRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    let mut lines = BufReader::new(reader).lines();
    let mut writer = writer;
    let handle: tools::SessionHandle = Arc::new(Mutex::new(None));
    let mut initialized = false;

    while let Some(line) = lines.next_line().await? {
        handle_line(&line, &mut writer, &handle, &config, &mut initialized).await?;
    }

    if let Some(session) = handle.lock().await.take() {
        session.shutdown().await;
    }
    Ok(())
}

/// Entry point wiring real stdin/stdout + stderr-only logging.
///
/// Call this from the `flashbrowse mcp` CLI command (Phase 4).
pub async fn serve_stdio(config: SessionConfig) -> Result<(), McpError> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .try_init()
        .ok();
    serve(tokio::io::stdin(), tokio::io::stdout(), config).await
}

async fn write_frame<W>(writer: &mut W, frame: &impl serde::Serialize) -> Result<(), McpError>
where
    W: tokio::io::AsyncWrite + Unpin,
{
    let mut line = serde_json::to_string(frame)?;
    line.push('\n');
    writer.write_all(line.as_bytes()).await?;
    writer.flush().await?;
    Ok(())
}
