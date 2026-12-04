//! Verified limits of `select`, locked so they cannot change silently.
//!
//! Both cases were probed against a real browser rather than assumed:
//!
//! - Options inside a closed shadow root: the option search cannot see them at
//!   all, so `select` fails with no matching option. An open shadow root works,
//!   and `select_combobox.rs` covers that.
//! - An out-of-process (cross-site) iframe: its content never enters the
//!   accessibility tree, so it has no action ID and no action can target it.
//!   `Page.getFrameTree` on the main session does not list such a frame. A
//!   same-host cross-origin frame is in-process and does work, which
//!   `select_cross_origin.rs` covers.
//!
//! These tests assert current behaviour on purpose. Whoever lifts either limit
//! updates the assertion here in the same change, so the docs and the code
//! cannot drift apart again.

use std::io::{BufRead, BufReader, Write};
use std::net::{Shutdown, TcpListener};
use std::time::Duration;

use flashbrowse_cdp::protocol::target;
use flashbrowse_core::{BrowserSession, SessionConfig};

/// A combobox that reports a successful selection back to its parent, so a
/// cross-origin click can be verified from the top frame.
const CHILD_HTML: &str = r#"<!doctype html><html><body>
<button id="t" role="combobox" aria-haspopup="listbox" aria-expanded="false" aria-controls="lb">Choose a country</button>
<div id="lb" role="listbox" hidden>
  <div role="option" data-value="fr">France</div>
  <div role="option" data-value="jp">Japan</div>
</div>
<script>
const t = document.getElementById('t');
const lb = document.getElementById('lb');
t.addEventListener('click', function () {
  if (lb.hasAttribute('hidden')) { lb.removeAttribute('hidden'); t.setAttribute('aria-expanded','true'); }
  else { lb.setAttribute('hidden',''); t.setAttribute('aria-expanded','false'); }
});
for (const o of lb.querySelectorAll('[role=option]')) {
  o.addEventListener('click', function () {
    window.__selected = o.getAttribute('data-value');
    t.textContent = o.textContent;
    lb.setAttribute('hidden','');
    t.setAttribute('aria-expanded','false');
    try { window.parent.postMessage({ selected: window.__selected }, '*'); } catch (e) {}
  });
}
</script>
</body></html>"#;

/// The same combobox shape, with the listbox in a closed shadow root.
const CLOSED_SHADOW_HTML: &str = r#"<!doctype html><html><body>
<div id="host"></div>
<script>
const host = document.getElementById('host');
const root = host.attachShadow({ mode: 'closed' });
root.innerHTML = [
  '<button id="trigger" role="combobox" aria-haspopup="listbox" aria-expanded="false">Pick a fruit</button>',
  '<div id="listbox" role="listbox" hidden>',
  '  <div role="option" data-value="apple">Apple</div>',
  '  <div role="option" data-value="banana">Banana</div>',
  '</div>'
].join('\n');
const trigger = root.getElementById('trigger');
const listbox = root.getElementById('listbox');
trigger.addEventListener('click', function () {
  if (listbox.hasAttribute('hidden')) { listbox.removeAttribute('hidden'); trigger.setAttribute('aria-expanded','true'); }
  else { listbox.setAttribute('hidden',''); trigger.setAttribute('aria-expanded','false'); }
});
for (const option of listbox.querySelectorAll('[role="option"]')) {
  option.addEventListener('click', function () {
    window.__selected = option.getAttribute('data-value');
    trigger.textContent = option.textContent;
    listbox.setAttribute('hidden','');
    trigger.setAttribute('aria-expanded','false');
  });
}
</script>
</body></html>"#;

/// Minimal single-body HTTP server. Drains the request head before responding,
/// matching the other integration tests.
fn spawn_server(body: String) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let body = body.clone();
            std::thread::spawn(move || {
                let mut stream = stream;
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                if let Ok(cloned) = stream.try_clone() {
                    let mut reader = BufReader::new(cloned);
                    let mut line = String::new();
                    while reader.read_line(&mut line).unwrap_or(0) > 0 {
                        if line == "\r\n" || line == "\n" {
                            break;
                        }
                        line.clear();
                    }
                }
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
                let _ = stream.shutdown(Shutdown::Write);
            });
        }
    });
    port
}

fn action_id_for(tree: &str, role: &str) -> Option<u32> {
    for line in tree.lines() {
        let trimmed = line.trim_start();
        let Some(rest) = trimmed.strip_prefix('[') else {
            continue;
        };
        let Some((id, tail)) = rest.split_once(']') else {
            continue;
        };
        if tail.trim_start().starts_with(role) {
            return id.parse().ok();
        }
    }
    None
}

async fn eval_string(session: &mut BrowserSession, expression: &str) -> String {
    session
        .evaluate(expression)
        .await
        .ok()
        .and_then(|value| value.as_str().map(str::to_string))
        .unwrap_or_default()
}

#[tokio::test]
async fn a_closed_shadow_root_combobox_reports_no_options() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let port = spawn_server(CLOSED_SHADOW_HTML.to_string());

    let mut session = BrowserSession::launch(SessionConfig::default())
        .await
        .expect("launch");
    let tree = session
        .open(&format!("http://127.0.0.1:{port}/"))
        .await
        .expect("open the closed shadow page");
    let id = action_id_for(&tree, "Combobox")
        .expect("the combobox must appear in the tree, even closed");

    let error = session
        .select(id, "Apple")
        .await
        .expect_err("a closed shadow root cannot be searched today");
    let message = error.to_string();
    assert!(
        message.contains("no option matching"),
        "the failure must be that no option was found: {message}"
    );

    let selected = eval_string(&mut session, "String(window.__selected)").await;
    assert_eq!(
        selected, "undefined",
        "nothing must have been selected inside the closed root"
    );

    session.shutdown().await;
}

/// A cross-site frame is out of process, and its content is absent from the
/// tree: no action ID exists for anything inside it. The iframe target does
/// exist, so this is the tree, not the page.
#[tokio::test]
async fn an_out_of_process_iframe_is_absent_from_the_tree() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let child_port = spawn_server(CHILD_HTML.to_string());
    let child_url = format!("http://127.0.0.1:{child_port}/child");
    let parent = format!(
        "<!doctype html><html><body><p>Before</p>\
<iframe style=\"width:420px;height:220px;border:0\" title=\"Frame\" \
src=\"{child_url}\"></iframe><p>After</p></body></html>"
    );
    let parent_port = spawn_server(parent);

    let mut session = BrowserSession::launch(SessionConfig::default())
        .await
        .expect("launch");
    let tree = session
        .open(&format!("http://localhost:{parent_port}/"))
        .await
        .expect("open the parent page");

    let targets = target::get_targets(&session.client())
        .await
        .expect("Target.getTargets");
    let out_of_process = targets
        .target_infos
        .iter()
        .any(|info| info.kind == "iframe" && info.url.contains("/child"));
    assert!(
        out_of_process,
        "the child must be an out-of-process frame for this test to mean anything"
    );

    assert!(
        tree.contains("Iframe"),
        "the iframe element itself is in the tree: {tree}"
    );
    assert!(
        !tree.contains("Combobox"),
        "an out-of-process frame's content must not be in the tree today: {tree}"
    );

    session.shutdown().await;
}
