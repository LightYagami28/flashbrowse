//! `flashbrowse open <url>` - print the compressed action tree.

use std::path::PathBuf;

use flashbrowse_core::{normalize_url, BrowserSession, ResourcePolicy, SessionConfig};

use super::session_file::write_session;
use flashbrowse_core::observability;

/// Ephemeral `open` or persistent (`--session-id` detach).
pub async fn run(
    url: String,
    session_id: Option<String>,
    chrome_path: Option<PathBuf>,
    resource_policy: ResourcePolicy,
) -> anyhow::Result<()> {
    let started = std::time::Instant::now();
    let url = normalize_or_record(&url, started)?;
    let config = SessionConfig {
        chrome_path,
        resource_policy,
        ..Default::default()
    };
    let mut session = BrowserSession::launch(config).await?;
    let tree = match session.open(&url).await {
        Ok(tree) => tree,
        Err(e) => {
            session.shutdown().await;
            let msg = e.to_string();
            observability::record_op("open", &url, started, None, false, Some(msg.clone()));
            return Err(e.into());
        }
    };
    let payload = (tree.len(), observability::count_actions(&tree));
    finish_session(session, session_id, &tree).await?;
    observability::record_op("open", &url, started, Some(payload), true, None);
    Ok(())
}

fn normalize_or_record(url: &str, started: std::time::Instant) -> anyhow::Result<String> {
    match normalize_url(url) {
        Ok(u) => Ok(u),
        Err(e) => {
            observability::record_op("open", url, started, None, false, Some(e.to_string()));
            Err(anyhow::anyhow!("{e}"))
        }
    }
}

async fn finish_session(
    session: BrowserSession,
    session_id: Option<String>,
    tree: &str,
) -> anyhow::Result<()> {
    match session_id {
        Some(id) => {
            crate::commands::session_file::validate_session_id(&id)?;
            let detached = session.detach();
            write_session(&id, &detached)?;
            println!("{tree}");
            println!(
                "(persistent session '{id}' pid {} - 'flashbrowse close --session-id {id}' to stop)",
                detached.pid
            );
        }
        None => {
            println!("{tree}");
            session.shutdown().await;
        }
    }
    Ok(())
}
