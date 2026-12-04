//! End-to-end `flashbrowse act --action select` through the CLI.
//!
//! The MCP path is covered in `flashbrowse-mcp/tests/breaking_v1_6_1.rs` and
//! the session method in `flashbrowse-core/tests/select_action.rs`. This closes
//! the remaining entry point, `commands/act.rs`, which parses `--value` and
//! delegates to `BrowserSession::select`. It asserts the value the action
//! reports in its returned tree, because a successful exit code alone is not
//! proof the option changed, and it fails against the v1.6.0 code the same way
//! the other two layers do.

use std::process::Command;

struct SessionGuard {
    bin: &'static str,
    id: String,
}

impl Drop for SessionGuard {
    fn drop(&mut self) {
        let _ = Command::new(self.bin)
            .args(["close", "--session-id", &self.id])
            .output();
    }
}

fn combobox_id(tree: &str) -> Option<u32> {
    tree.lines().find_map(|line| {
        let line = line.trim_start();
        if !line.contains("Combobox") {
            return None;
        }
        let start = line.find('[')? + 1;
        let end = line[start..].find(']')? + start;
        line[start..end].parse().ok()
    })
}

const SELECT_HTML: &str = "<html><body><select id=\"country\">\
<option value=\"fr\">France</option>\
<option value=\"jp\" selected>Japan</option>\
</select></body></html>";

#[test]
fn act_select_changes_the_option_through_the_cli() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }

    let bin = env!("CARGO_BIN_EXE_flashbrowse");
    let session_id = format!("test-select-{}", std::process::id());
    let _guard = SessionGuard {
        bin,
        id: session_id.clone(),
    };

    let url = format!("data:text/html,{SELECT_HTML}");
    let open = Command::new(bin)
        .args(["open", &url, "--session-id", &session_id])
        .output()
        .expect("run flashbrowse open");
    assert!(
        open.status.success(),
        "open failed: stdout={}, stderr={}",
        String::from_utf8_lossy(&open.stdout),
        String::from_utf8_lossy(&open.stderr)
    );
    let open_out = String::from_utf8_lossy(&open.stdout);
    // Precondition: the fixture starts on Japan.
    assert!(
        open_out.contains("value=\"Japan\""),
        "the tree must start on Japan for this test to mean anything:\n{open_out}"
    );
    let id = combobox_id(&open_out)
        .unwrap_or_else(|| panic!("no numbered Combobox in the open tree:\n{open_out}"));

    // Select by visible text, the documented path.
    let act = Command::new(bin)
        .args([
            "act",
            &id.to_string(),
            "--session-id",
            &session_id,
            "--action",
            "select",
            "--value",
            "France",
        ])
        .output()
        .expect("run flashbrowse act select");
    assert!(
        act.status.success(),
        "act select failed: stdout={}, stderr={}",
        String::from_utf8_lossy(&act.stdout),
        String::from_utf8_lossy(&act.stderr)
    );

    // The action returns a fresh tree; the select's value must have moved.
    let act_out = String::from_utf8_lossy(&act.stdout);
    assert!(
        act_out.contains("value=\"France\""),
        "act select must return a tree whose Combobox value is France:\n{act_out}"
    );
    assert!(
        act_out.contains("France (selected)"),
        "the France option must be the selected one:\n{act_out}"
    );
    assert!(
        !act_out.contains("value=\"Japan\""),
        "Japan must no longer be the Combobox value:\n{act_out}"
    );
}
