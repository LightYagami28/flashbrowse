//! `flashbrowse bench [urls...]` - size/latency/memory benchmarks.

use std::path::PathBuf;
use std::time::Instant;

use flashbrowse_cdp::protocol::runtime;
use flashbrowse_core::observability;
use flashbrowse_core::{normalize_url, BrowserSession, ResourcePolicy, SessionConfig};

/// Standard default targets (kept network-minimal for CI speed).
const DEFAULT_URLS: &[&str] = &["https://example.com"];

/// Size estimate in *characters* (caller passes char count, not bytes).
fn unit_estimate(chars: usize) -> usize {
    chars.div_ceil(4)
}

fn char_count(s: &str) -> usize {
    s.chars().count()
}

#[cfg(unix)]
fn rss_mb(pid: Option<u32>) -> Option<f64> {
    let pid = pid?;
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    let line = status.lines().find(|l| l.starts_with("VmRSS"))?;
    let kb: f64 = line.split_whitespace().nth(1)?.parse::<f64>().ok()?;
    Some(kb / 1024.0)
}

#[cfg(not(unix))]
fn rss_mb(_pid: Option<u32>) -> Option<f64> {
    None
}

/// Run benchmarks against `urls` (or defaults) and print a table.
pub async fn run(
    urls: Vec<String>,
    chrome_path: Option<PathBuf>,
    resource_policy: ResourcePolicy,
) -> anyhow::Result<()> {
    let started = std::time::Instant::now();
    let targets = resolve_targets(urls, started)?;
    print_header();
    let any_fail = run_targets(&targets, chrome_path, resource_policy).await;
    let joined = targets.join(",");
    let err = if any_fail {
        Some("one or more targets failed".to_string())
    } else {
        None
    };
    observability::record_op("bench", &joined, started, None, !any_fail, err);
    Ok(())
}

fn resolve_targets(urls: Vec<String>, started: std::time::Instant) -> anyhow::Result<Vec<String>> {
    let targets: Vec<String> = if urls.is_empty() {
        DEFAULT_URLS.iter().map(|s| s.to_string()).collect()
    } else {
        urls
    };
    match targets
        .iter()
        .map(|u| normalize_url(u))
        .collect::<Result<Vec<_>, _>>()
    {
        Ok(resolved) => Ok(resolved),
        Err(e) => {
            observability::record_op(
                "bench",
                &targets.join(","),
                started,
                None,
                false,
                Some(e.to_string()),
            );
            Err(anyhow::anyhow!("{e}"))
        }
    }
}

fn print_header() {
    println!(
        "{:<38} {:>10} {:>12} {:>10} {:>10}",
        "URL", "Raw HTML", "AXTree", "Latency", "RSS"
    );
    println!(
        "{:-<38} {:-<10} {:-<12} {:-<10} {:-<10}",
        "", "", "", "", ""
    );
}

async fn run_targets(
    targets: &[String],
    chrome_path: Option<PathBuf>,
    resource_policy: ResourcePolicy,
) -> bool {
    let mut any_fail = false;
    for url in targets {
        match bench_one(url, chrome_path.clone(), resource_policy).await {
            Ok(row) => print_row(url, &row),
            Err(e) => {
                any_fail = true;
                println!("{:<38} FAIL: {e}", trim_url(url));
            }
        }
    }
    any_fail
}

fn print_row(url: &str, row: &BenchRow) {
    let rss = row
        .rss_mb
        .map(|m| format!("{m:.0}M"))
        .unwrap_or_else(|| "n/a".to_string());
    let reduction = if row.raw_units > 0 && row.ax_units > 0 {
        format!(
            "  ({:.0}% reduction)",
            (1.0 - row.ax_units as f64 / row.raw_units as f64) * 100.0
        )
    } else {
        String::new()
    };
    println!(
        "{:<38} {:>8}t {:>10}t {:>8}ms {:>7}{}",
        trim_url(url),
        row.raw_units,
        row.ax_units,
        row.latency_ms,
        rss,
        reduction
    );
}

struct BenchRow {
    raw_units: usize,
    ax_units: usize,
    latency_ms: u128,
    rss_mb: Option<f64>,
}

async fn bench_one(
    url: &str,
    chrome_path: Option<PathBuf>,
    resource_policy: ResourcePolicy,
) -> anyhow::Result<BenchRow> {
    let config = SessionConfig {
        chrome_path,
        resource_policy,
        ..Default::default()
    };
    let start = Instant::now();
    let mut session = BrowserSession::launch(config).await?;
    let tree = match session.open(url).await {
        Ok(t) => t,
        Err(e) => {
            session.shutdown().await;
            return Err(e.into());
        }
    };
    let latency_ms = start.elapsed().as_millis();
    let pid = session.pid();

    // Raw HTML token estimate from in-page outerHTML.
    let raw_chars = match runtime::evaluate(
        &session.client(),
        session.session_id(),
        "document.documentElement.outerHTML.length",
    )
    .await
    {
        Ok(r) => r
            .result
            .value
            .and_then(|v| v.as_u64())
            .map(|n| n as usize)
            .unwrap_or(0),
        Err(_) => 0,
    };

    let rss = rss_mb(pid);
    session.shutdown().await;

    let tree_chars = char_count(&tree);
    Ok(BenchRow {
        raw_units: unit_estimate(raw_chars),
        ax_units: unit_estimate(tree_chars),
        latency_ms,
        rss_mb: rss,
    })
}

fn trim_url(url: &str) -> String {
    if url.chars().count() > 38 {
        let s: String = url.chars().take(35).collect();
        format!("{s}...")
    } else {
        url.to_string()
    }
}
