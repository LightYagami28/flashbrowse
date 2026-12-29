//! `flashbrowse close --session-id <id>` - stop a persistent browser.

use super::session_file::{
    kill_pid, pid_alive, pid_belongs_to_chrome, read_session, remove_session,
};
use flashbrowse_core::observability;

/// Kill the detached Chromium and drop the session file.
/// Refuses to kill if the pid no longer belongs to Chrome (H2).
pub async fn run(session_id: String) -> anyhow::Result<()> {
    let started = std::time::Instant::now();
    let persisted =
        read_session(&session_id)?.ok_or_else(|| anyhow::anyhow!("no session '{session_id}'"))?;
    report_kill(persisted.pid);
    remove_session(&session_id)?;
    println!("removed session '{session_id}'");
    observability::record_op("close", &session_id, started, None, true, None);
    Ok(())
}

fn report_kill(pid: u32) {
    if pid == 0 || !pid_alive(pid) {
        if pid != 0 {
            println!("session browser pid {pid} already gone");
        }
        return;
    }
    if pid_belongs_to_chrome(pid) {
        kill_pid(pid);
        println!("killed browser pid {pid}");
        return;
    }
    println!("pid {pid} no longer belongs to Chrome - refusing to kill (possible PID reuse)");
}
