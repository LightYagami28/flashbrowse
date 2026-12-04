use std::future::Future;

use flashbrowse_core::{BrowserSession, CoreError, DetachedSession, SessionConfig};

fn assert_launch_future<F>(_: F)
where
    F: Future<Output = Result<BrowserSession, CoreError>>,
{
}

#[tokio::test]
async fn legacy_chrome_session_api_compiles() {
    assert_launch_future(BrowserSession::launch(SessionConfig::default()));

    let _: fn(BrowserSession) -> DetachedSession = BrowserSession::detach;
    let _: fn(&BrowserSession) -> DetachedSession = BrowserSession::detached_metadata;
    let _: fn(&BrowserSession, bool, Option<String>) = BrowserSession::set_dialog_override;
    let _: fn(&BrowserSession) = BrowserSession::clear_dialog_override;
    let _: fn(&BrowserSession) -> Option<flashbrowse_core::DialogInfo> =
        BrowserSession::take_dialog_info;
}
