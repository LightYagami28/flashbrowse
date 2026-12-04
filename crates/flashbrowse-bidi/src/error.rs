//! Error types for `flashbrowse-bidi`.

use std::path::PathBuf;

use thiserror::Error;

/// Firefox is not installed or not on PATH.
#[derive(Debug, Error)]
#[error("no Firefox binary found (searched: {searched:?})")]
pub struct FirefoxNotAvailable {
    pub searched: Vec<String>,
}

/// Errors surfaced by the Firefox WebDriver BiDi launcher, transport, or protocol layer.
#[derive(Debug, Error)]
pub enum BidiError {
    #[error(transparent)]
    FirefoxNotAvailable(#[from] FirefoxNotAvailable),

    #[error("failed to spawn Firefox at {path}: {source}")]
    SpawnFailed {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },

    #[error("timed out waiting for WebDriver BiDi WebSocket URL after {seconds}s{stderr}")]
    LaunchTimeout {
        seconds: u64,
        /// Preformatted stderr tail (`""` when nothing was captured).
        stderr: String,
    },

    #[error("Firefox exited before publishing WebDriver BiDi endpoint (code: {code:?}){stderr}")]
    ExitedEarly {
        code: Option<i32>,
        /// Preformatted stderr tail (`""` when nothing was captured).
        stderr: String,
    },

    #[error("launch failed: {0}")]
    LaunchFailed(String),

    #[error("failed to connect WebSocket to {url}: {detail}")]
    WsConnectFailed { url: String, detail: String },

    #[error("WebDriver BiDi call timed out: {method}")]
    Timeout { method: String },

    #[error("WebDriver BiDi socket disconnected while awaiting response for {method}")]
    Disconnected { method: String },

    #[error("JSON nesting exceeds WebDriver BiDi depth limit")]
    DepthLimitExceeded,

    #[error("WebDriver BiDi protocol error for {method}: {error}: {message}")]
    ProtocolError {
        method: String,
        error: String,
        message: String,
    },

    #[error("JSON serialization error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}
