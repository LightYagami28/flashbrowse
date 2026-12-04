//! Isolated browser context cleanup.
//!
//! A `Target.disposeBrowserContext` that returns `Ok` is not proof that the
//! context is gone, so these tests ask Chrome directly with
//! `Target.getBrowserContexts`.

use flashbrowse_cdp::protocol::target;
use flashbrowse_core::{BrowserSession, SessionConfig};

async fn open_session() -> BrowserSession {
    let mut session = BrowserSession::launch(SessionConfig::default())
        .await
        .expect("launch");
    session
        .open("data:text/html,<p>context cleanup</p>")
        .await
        .expect("open");
    session
}

async fn listed_contexts(session: &BrowserSession) -> Vec<String> {
    target::get_browser_contexts(&session.client())
        .await
        .expect("Target.getBrowserContexts")
        .browser_context_ids
}

#[tokio::test]
async fn closing_an_isolated_context_removes_it_from_chrome() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let session = open_session().await;
    let before = listed_contexts(&session).await;

    let isolated = session
        .create_isolated_context(&SessionConfig::default())
        .await
        .expect("create an isolated context");
    let id = isolated
        .browser_context_id()
        .expect("an isolated session has a context id")
        .to_string();
    let during = listed_contexts(&session).await;
    assert!(
        during.contains(&id),
        "Chrome must list the new context: {during:?}"
    );

    isolated
        .close_isolated_context()
        .await
        .expect("close the isolated context");

    let after = listed_contexts(&session).await;
    assert!(
        !after.contains(&id),
        "the closed context must be gone from Chrome: {after:?}"
    );
    assert_eq!(
        after.len(),
        before.len(),
        "closing must not leave a context behind"
    );
    session.shutdown().await;
}

#[tokio::test]
async fn repeated_create_and_close_does_not_leak_contexts() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let session = open_session().await;
    let before = listed_contexts(&session).await;

    for round in 0..5 {
        let isolated = session
            .create_isolated_context(&SessionConfig::default())
            .await
            .expect("create an isolated context");
        let id = isolated
            .browser_context_id()
            .expect("context id")
            .to_string();
        isolated
            .close_isolated_context()
            .await
            .unwrap_or_else(|error| panic!("round {round} close failed: {error}"));
        let after = listed_contexts(&session).await;
        assert!(
            !after.contains(&id),
            "round {round} left its context behind: {after:?}"
        );
        assert_eq!(
            after.len(),
            before.len(),
            "round {round} leaked a context: {after:?}"
        );
    }
    session.shutdown().await;
}

/// A context that is dropped without an explicit close must still be disposed
/// by the cleanup guard.
#[tokio::test]
async fn dropping_an_isolated_context_disposes_it() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let session = open_session().await;
    let before = listed_contexts(&session).await;

    let id = {
        let isolated = session
            .create_isolated_context(&SessionConfig::default())
            .await
            .expect("create an isolated context");
        isolated
            .browser_context_id()
            .expect("context id")
            .to_string()
    };

    // The guard schedules the disposal on drop; poll until Chrome reports it.
    // The scheduled dispose is one unbounded CDP call, so the deadline has to be
    // longer than the transport's own 15 s `CALL_TIMEOUT`.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    loop {
        let after = listed_contexts(&session).await;
        if !after.contains(&id) {
            assert_eq!(after.len(), before.len(), "no context may be left behind");
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "the dropped context was never disposed: {after:?}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    session.shutdown().await;
}

/// Closing a context Chrome already dropped must succeed.
///
/// This is the path that proves disposal verification is advisory rather than
/// authoritative: `Target.disposeBrowserContext` answers "not found", which is
/// the outcome the caller wanted, so the close reports success instead of
/// failing on a context that is already gone.
#[tokio::test]
async fn closing_a_context_chrome_already_dropped_succeeds() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let session = open_session().await;
    let before = listed_contexts(&session).await;

    let isolated = session
        .create_isolated_context(&SessionConfig::default())
        .await
        .expect("create an isolated context");
    let id = isolated
        .browser_context_id()
        .expect("context id")
        .to_string();

    // Drop the context behind the session's back.
    target::dispose_browser_context(&session.client(), &id)
        .await
        .expect("dispose the context out of band");
    let gone = listed_contexts(&session).await;
    assert!(
        !gone.contains(&id),
        "the out-of-band dispose must have removed it: {gone:?}"
    );

    isolated
        .close_isolated_context()
        .await
        .expect("closing an already-gone context must succeed");

    let after = listed_contexts(&session).await;
    assert_eq!(
        after.len(),
        before.len(),
        "no context may be left behind: {after:?}"
    );
    session.shutdown().await;
}
