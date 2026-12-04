//! `flashbrowse close --session-id <id>` - stop a persistent browser.

use super::session_file::{
    kill_pid, pid_alive, pid_belongs_to_browser, read_session, remove_session,
    remove_session_keeping_profile,
};
use flashbrowse_core::observability;

/// Kill the detached browser process and drop the session file.
/// Refuses to kill if the pid no longer belongs to that browser (H2).
pub async fn run(session_id: String) -> anyhow::Result<()> {
    let started = std::time::Instant::now();
    let persisted =
        read_session(&session_id)?.ok_or_else(|| anyhow::anyhow!("no session '{session_id}'"))?;
    let mut message = None;
    let mut keep_profile = false;
    if persisted.pid != 0 && pid_alive(persisted.pid) {
        if pid_belongs_to_browser(persisted.pid, persisted.engine) {
            kill_pid(persisted.pid)?;
            message = Some(format!("killed browser pid {}", persisted.pid));
        } else {
            // The pid is alive but is not the browser we recorded - either PID
            // reuse, or this binary does not recognise the engine (an older
            // flashbrowse reading a newer record). A live process may still be
            // using the profile, so the record goes and the profile stays.
            keep_profile = true;
            message = Some(format!(
                "pid {} no longer belongs to {} - refusing to kill (possible PID reuse); kept profile {}",
                persisted.pid,
                persisted.engine.as_str(),
                persisted.user_data_dir
            ));
        }
    } else if persisted.pid != 0 {
        message = Some(format!(
            "session browser pid {} already gone",
            persisted.pid
        ));
    }
    if keep_profile {
        remove_session_keeping_profile(&session_id)?;
    } else {
        remove_session(&session_id)?;
    }
    if let Some(message) = message {
        crate::write_stdout(format_args!("{message}"))?;
    }
    crate::write_stdout(format_args!("removed session '{session_id}'"))?;
    observability::record_op("close", &session_id, started, None, true, None);
    Ok(())
}
