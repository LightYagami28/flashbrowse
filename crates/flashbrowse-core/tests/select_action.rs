//! Live `select` action against `data:` pages. Requires system Chromium -
//! skipped when absent.

use flashbrowse_core::{BrowserSession, SessionConfig};

const PAGE: &str = "data:text/html,<html><body><select aria-label='Country'><option>Italy</option><option>France</option></select></body></html>";

/// The page has exactly one actionable element; return its action id.
fn only_action_id(session: &BrowserSession, tree: &str) -> u32 {
    let ids: Vec<u32> = session.action_map().keys().copied().collect();
    assert_eq!(
        ids.len(),
        1,
        "expected one action, tree:
{tree}"
    );
    ids[0]
}

#[tokio::test]
async fn select_picks_option_and_updates_dom_value() {
    if flashbrowse_cdp::find_chrome(None).is_err() {
        eprintln!("SKIP: no Chromium binary found");
        return;
    }
    let mut session = BrowserSession::launch(SessionConfig::default())
        .await
        .expect("launch");
    let tree = session.open(PAGE).await.expect("open");
    let id = only_action_id(&session, &tree);

    session.select(id, "France").await.expect("select France");

    let value = session
        .evaluate("document.querySelector('select').value")
        .await
        .expect("evaluate");
    assert_eq!(value.as_str(), Some("France"));
    session.shutdown().await;
}

#[tokio::test]
async fn select_without_matching_option_is_an_error() {
    if flashbrowse_cdp::find_chrome(None).is_err() {
        eprintln!("SKIP: no Chromium binary found");
        return;
    }
    let mut session = BrowserSession::launch(SessionConfig::default())
        .await
        .expect("launch");
    let tree = session.open(PAGE).await.expect("open");
    let id = only_action_id(&session, &tree);

    let res = session.select(id, "Atlantis").await;
    assert!(res.is_err(), "no-match select must fail, got {res:?}");

    let value = session
        .evaluate("document.querySelector('select').value")
        .await
        .expect("evaluate");
    assert_eq!(value.as_str(), Some("Italy"));
    session.shutdown().await;
}
