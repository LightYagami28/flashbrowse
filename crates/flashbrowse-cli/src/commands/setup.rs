//! `flashbrowse setup` - download Chrome-for-Testing headless shell.
//!
//! Installs to `~/.cache/flashbrowse/chrome/` (Linux/macOS) or
//! `%LOCALAPPDATA%\flashbrowse\chrome\` (Windows). No manual Chrome
//! install needed afterwards - `find_chrome()` falls back to this dir.
//!
//! Pin the CFT version with env `FLASHBROWSE_CHROME_VERSION` (e.g. `131.0.6778.85`).

use std::path::{Path, PathBuf};

use futures_util::StreamExt;
use serde_json::Value;

/// Chrome-for-Testing stable metadata.
const VERSIONS_URL: &str =
    "https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json";

/// User-data/cache dir for the managed browser.
pub fn managed_chrome_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            return PathBuf::from(local).join("flashbrowse").join("chrome");
        }
    }
    if let Ok(xdg) = std::env::var("XDG_CACHE_HOME") {
        if !xdg.is_empty() {
            return PathBuf::from(xdg).join("flashbrowse").join("chrome");
        }
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
    PathBuf::from(home)
        .join(".cache")
        .join("flashbrowse")
        .join("chrome")
}

/// Locate an already-installed managed binary, if any.
pub fn find_managed_binary() -> Option<PathBuf> {
    let root = managed_chrome_dir();
    // Search root and one level deep (extracted zip layout).
    let mut candidates = vec![
        root.join("chrome-headless-shell"),
        root.join("chrome-headless-shell.exe"),
    ];
    if let Ok(rd) = std::fs::read_dir(&root) {
        for entry in rd.flatten() {
            for sub in [
                "chrome-headless-shell",
                "chrome-headless-shell.exe",
                "chrome",
                "chrome.exe",
            ] {
                candidates.push(entry.path().join(sub));
            }
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

fn platform_key() -> &'static str {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        "mac-arm64"
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        "mac-x64"
    }
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        "win64"
    }
    #[cfg(all(target_os = "windows", target_arch = "x86"))]
    {
        "win32"
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    {
        "linux-arm64"
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        "linux64"
    }
    #[cfg(not(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "x86_64"),
        all(target_os = "windows", target_arch = "x86_64"),
        all(target_os = "windows", target_arch = "x86"),
        all(target_os = "linux", target_arch = "aarch64"),
        all(target_os = "linux", target_arch = "x86_64")
    )))]
    {
        "unsupported"
    }
}

/// Pick the `chrome-headless-shell` download URL for this platform,
/// falling back to full `chrome` when headless-shell is absent.
/// Returns `(url, version)`.
async fn resolve_download(client: &reqwest::Client) -> anyhow::Result<(String, String)> {
    let meta = fetch_metadata(client).await?;
    let pinned = pinned_version();
    let (version, downloads) = match pinned {
        Some(ref want) => pinned_downloads(&meta, want)?,
        None => stable_downloads(&meta)?,
    };
    let platform = require_platform()?;
    let url = platform_url(&downloads, platform, &version)?;
    Ok((url, version))
}

async fn fetch_metadata(client: &reqwest::Client) -> anyhow::Result<Value> {
    let meta = client
        .get(VERSIONS_URL)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    Ok(meta)
}

fn pinned_version() -> Option<String> {
    std::env::var("FLASHBROWSE_CHROME_VERSION")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

/// The pinned Chrome version from the metadata, as `(version, downloads)`.
fn pinned_downloads(meta: &Value, want: &str) -> anyhow::Result<(String, Value)> {
    let versions = meta
        .get("versions")
        .and_then(|value| value.as_array())
        .ok_or_else(|| anyhow::anyhow!("no versions[] in metadata (pin {want})"))?;
    let entry = versions
        .iter()
        .find(|value| value.get("version").and_then(|x| x.as_str()) == Some(want))
        .ok_or_else(|| anyhow::anyhow!("Chrome version {want} not in CFT metadata"))?;
    let version = entry
        .get("version")
        .and_then(|value| value.as_str())
        .unwrap_or(want)
        .to_string();
    let downloads = entry
        .get("downloads")
        .ok_or_else(|| anyhow::anyhow!("no downloads for pinned version {want}"))?
        .clone();
    Ok((version, downloads))
}

/// The current Stable channel from the metadata, as `(version, downloads)`.
fn stable_downloads(meta: &Value) -> anyhow::Result<(String, Value)> {
    let stable = meta
        .get("channels")
        .and_then(|channels| channels.get("Stable"))
        .ok_or_else(|| anyhow::anyhow!("unexpected metadata shape"))?;
    let version = stable
        .get("version")
        .and_then(|value| value.as_str())
        .unwrap_or("unknown")
        .to_string();
    let downloads = stable
        .get("downloads")
        .ok_or_else(|| anyhow::anyhow!("no downloads in metadata"))?
        .clone();
    Ok((version, downloads))
}

fn require_platform() -> anyhow::Result<&'static str> {
    let platform = platform_key();
    if platform == "unsupported" {
        let os = std::env::consts::OS;
        let arch = std::env::consts::ARCH;
        anyhow::bail!(
            "unsupported platform for managed Chrome ({os}/{arch}). \
             Install Chrome manually and pass --chrome-path."
        );
    }
    Ok(platform)
}

/// Metadata layout: downloads[kind][] where each entry has `platform` + `url`.
/// Prefer headless shell (small, headless-only - exactly flashbrowse's needs).
fn platform_url(downloads: &Value, platform: &str, version: &str) -> anyhow::Result<String> {
    for kind in ["chrome-headless-shell", "chrome"] {
        if let Some(entries) = downloads.get(kind).and_then(|value| value.as_array()) {
            for entry in entries {
                if entry.get("platform").and_then(|value| value.as_str()) == Some(platform) {
                    if let Some(url) = entry.get("url").and_then(|value| value.as_str()) {
                        return Ok(url.to_string());
                    }
                }
            }
        }
    }
    anyhow::bail!("no chrome download for {platform} (version {version})")
}

/// `flashbrowse setup [--force]` - download Chrome-for-Testing.
pub async fn run(force: bool) -> anyhow::Result<()> {
    let started = std::time::Instant::now();
    let dir = managed_chrome_dir();
    if !force {
        if let Some(bin) = find_managed_binary() {
            println!("managed Chrome already installed at {}", bin.display());
            println!("(run 'flashbrowse setup --force' to reinstall)");
            flashbrowse_core::observability::record_op(
                "setup", "cached", started, None, true, None,
            );
            return Ok(());
        }
    }

    let client = reqwest::Client::builder()
        .user_agent("flashbrowse-setup/0.1")
        .build()?;
    eprintln!(
        "resolving Chrome-for-Testing stable ({} ...)...",
        platform_key()
    );
    let (url, version) = resolve_download(&client).await?;
    eprintln!("chrome-headless-shell {version} <- {url}");

    std::fs::create_dir_all(&dir)?;
    let tmp_zip = tmp_zip_path(&dir);
    if let Err(e) = download_zip(&client, &url, &tmp_zip).await {
        let _ = std::fs::remove_file(&tmp_zip);
        return Err(e);
    }

    extract_zip(&dir, &tmp_zip)?;
    let _ = std::fs::remove_file(&tmp_zip);

    let bin = find_managed_binary().ok_or_else(|| {
        anyhow::anyhow!(
            "download finished but binary not found under {}",
            dir.display()
        )
    })?;
    finalize_install(&dir, &bin, &version)?;
    flashbrowse_core::observability::record_op("setup", &version, started, None, true, None);
    Ok(())
}

fn tmp_zip_path(dir: &Path) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    dir.join(format!(
        ".flashbrowse-chrome-{}-{}.zip",
        std::process::id(),
        nanos
    ))
}

async fn download_zip(
    client: &reqwest::Client,
    url: &str,
    tmp_zip: &PathBuf,
) -> anyhow::Result<()> {
    let resp = client.get(url).send().await?.error_for_status()?;
    let total = resp.content_length().unwrap_or(0);
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(tmp_zip)?;
    let mut downloaded: u64 = 0;
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk?;
        use std::io::Write;
        file.write_all(&chunk)?;
        downloaded += chunk.len() as u64;
        if total > 0 {
            eprint!(
                "\r  downloaded {:.1} / {:.1} MB",
                downloaded as f64 / (1024.0 * 1024.0),
                total as f64 / (1024.0 * 1024.0)
            );
        }
    }
    eprintln!();
    Ok(())
}

fn extract_zip(dir: &Path, tmp_zip: &Path) -> anyhow::Result<()> {
    std::fs::create_dir_all(dir)?;
    let extract_tmp = dir.join(".extract-tmp");
    let _ = std::fs::remove_dir_all(&extract_tmp);
    std::fs::create_dir_all(&extract_tmp)?;
    let file = std::fs::File::open(tmp_zip)?;
    let mut zip = zip::ZipArchive::new(file)?;
    zip.extract(&extract_tmp)?;
    flatten_single_dir(&extract_tmp)?;
    move_staged_into_dir(&extract_tmp, dir)?;
    std::fs::remove_dir(&extract_tmp)?;
    Ok(())
}

fn flatten_single_dir(extract_tmp: &Path) -> anyhow::Result<()> {
    let staged: Vec<PathBuf> = std::fs::read_dir(extract_tmp)?
        .flatten()
        .map(|e| e.path())
        .collect();
    if staged.len() == 1 && staged[0].is_dir() {
        let inner = staged[0].clone();
        for entry in std::fs::read_dir(&inner)?.flatten() {
            let dst = extract_tmp.join(entry.file_name());
            std::fs::rename(entry.path(), &dst)?;
        }
        let _ = std::fs::remove_dir(&inner);
    }
    Ok(())
}

fn move_staged_into_dir(extract_tmp: &Path, dir: &Path) -> anyhow::Result<()> {
    for entry in std::fs::read_dir(extract_tmp)?.flatten() {
        let dst = dir.join(entry.file_name());
        if dst.exists() {
            let _ = std::fs::remove_dir_all(&dst);
            let _ = std::fs::remove_file(&dst);
        }
        std::fs::rename(entry.path(), &dst)?;
    }
    Ok(())
}

fn finalize_install(dir: &Path, bin: &Path, version: &str) -> anyhow::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(bin, std::fs::Permissions::from_mode(0o755));
    }
    let _ = std::fs::write(dir.join("VERSION"), version);
    let out = std::process::Command::new(bin).arg("--version").output();
    match out {
        Ok(o) if o.status.success() => {
            println!(
                "OK managed Chrome {} at {}",
                String::from_utf8_lossy(&o.stdout).trim(),
                bin.display()
            );
        }
        _ => println!("installed at {} (verify manually)", bin.display()),
    }
    println!("try: flashbrowse open https://example.com");
    Ok(())
}
