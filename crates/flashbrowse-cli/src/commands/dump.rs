//! `flashbrowse dump <url> --format markdown|axtree`.

use std::path::PathBuf;

use flashbrowse_core::{normalize_url, BrowserSession, ResourcePolicy, SessionConfig};

use flashbrowse_core::observability;

/// Emit Markdown (default) or the formatted AXTree for `url`.
/// Format is validated BEFORE launch so a typo costs zero browsers (H7).
pub async fn run(
    url: String,
    format: String,
    chrome_path: Option<PathBuf>,
    resource_policy: ResourcePolicy,
) -> anyhow::Result<()> {
    let started = std::time::Instant::now();
    validate_format(&format)?;
    let url = normalize_or_record(&url, started)?;
    let config = SessionConfig {
        chrome_path,
        resource_policy,
        ..Default::default()
    };
    let mut session = BrowserSession::launch(config).await?;
    let result = render_dump(&mut session, &url, &format).await;
    session.shutdown().await;
    let out = result.map_err(|e| record_err("dump", &url, started, e.to_string()))?;
    println!("{out}");
    let actions = if format == "axtree" {
        observability::count_actions(&out)
    } else {
        0
    };
    observability::record_op(
        "dump",
        &url,
        started,
        Some((out.len(), actions)),
        true,
        None,
    );
    Ok(())
}

fn validate_format(format: &str) -> anyhow::Result<()> {
    match format {
        "markdown" | "axtree" => Ok(()),
        other => Err(anyhow::anyhow!(
            "unknown --format '{other}' (expected markdown|axtree)"
        )),
    }
}

fn normalize_or_record(url: &str, started: std::time::Instant) -> anyhow::Result<String> {
    match normalize_url(url) {
        Ok(u) => Ok(u),
        Err(e) => {
            observability::record_op("dump", url, started, None, false, Some(e.to_string()));
            Err(anyhow::anyhow!("{e}"))
        }
    }
}

async fn render_dump(
    session: &mut BrowserSession,
    url: &str,
    format: &str,
) -> Result<String, flashbrowse_core::CoreError> {
    let _ = session.open(url).await?;
    match format {
        "markdown" => session.extract_markdown().await,
        "axtree" => Ok(session.last_tree().to_string()),
        _ => unreachable!("validated above"),
    }
}

fn record_err(op: &str, target: &str, started: std::time::Instant, msg: String) -> anyhow::Error {
    observability::record_op(op, target, started, None, false, Some(msg.clone()));
    anyhow::anyhow!(msg)
}
