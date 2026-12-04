//! Fault injection at the page level: a server that hangs or truncates.
//!
//! The point is not what the tree looks like for a broken page, it is that a
//! broken page cannot hang the session or leave it unusable. Every test also
//! asserts the fault really was injected, because a test that never reached the
//! server would pass for the wrong reason.
//!
//! Each server serves a body only it serves, so a response identifies its
//! origin. That was added after a flake that failed five runs in six under
//! parallel load and never alone: the fixture used to answer sockets that had
//! sent no request, and Chrome could match a stale buffered response to a
//! later navigation, so a stopped server appeared to serve a URL it never
//! received. The fixture no longer answers a socket that sent nothing, and a
//! distinct body per server means any other responder is caught rather than
//! mistaken for ours.

mod common;

use std::time::{Duration, Instant};

use common::fault_server::{FaultServer, Mode};
use flashbrowse_core::{BrowserSession, SessionConfig};

/// Worst case for one `open` against a server that never answers, derived from
/// the transport rather than guessed: `Page.navigate` can burn one
/// `CALL_TIMEOUT`, the joined title/url evaluates another, the settle loop its
/// own deadline, and one trailing in-flight AX fetch one more, each 15 s. The
/// margin absorbs scheduling noise so this stays a bound on hanging rather
/// than a wall-clock race.
const OPEN_BUDGET: Duration = Duration::from_secs(90);

/// Each server serves a body only it serves, so a response identifies its
/// origin. One shared body let a stale response pass as our own.
const HANG_HTML: &str =
    "<!doctype html><html><body><h1>Fault hang</h1><button>Press</button></body></html>";
const TRUNCATED_HTML: &str =
    "<!doctype html><html><body><h1>Fault truncated</h1><button>Press</button></body></html>";
const SERVE_HTML: &str =
    "<!doctype html><html><body><h1>Fault served</h1><button>Press</button></body></html>";

/// A page that never answers must not hang `open`, and the session must stay
/// usable afterwards.
#[tokio::test]
async fn a_hanging_server_does_not_hang_the_session() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let server = FaultServer::start(Mode::Hang, HANG_HTML);
    let mut session = BrowserSession::launch(SessionConfig::default())
        .await
        .expect("launch");

    let started = Instant::now();
    let outcome = session.open(&server.url()).await;
    let elapsed = started.elapsed();
    assert!(
        elapsed < OPEN_BUDGET,
        "open against a hanging server must be bounded, took {elapsed:?}"
    );
    assert!(
        server.hits() >= 1,
        "the browser must have reached the hanging server"
    );
    assert!(
        elapsed >= Duration::from_secs(5),
        "a hanging server cannot answer in {elapsed:?}; this looks like a refused connection, not a hang"
    );
    if let Err(error) = &outcome {
        eprintln!("hanging open reported: {error}");
    }

    let recovered = session
        .open("data:text/html,<p>recovered</p>")
        .await
        .expect("the session must still open a good page");
    assert!(
        recovered.contains("recovered"),
        "the recovered tree must show the new page: {recovered}"
    );

    server.stop();
    session.shutdown().await;
}

/// A response that ends early must not hang `open` either.
#[tokio::test]
async fn a_truncated_response_does_not_hang_the_session() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let server = FaultServer::start(Mode::Truncated, TRUNCATED_HTML);
    let mut session = BrowserSession::launch(SessionConfig::default())
        .await
        .expect("launch");

    let started = Instant::now();
    let outcome = session.open(&server.url()).await;
    let elapsed = started.elapsed();
    assert!(
        elapsed < OPEN_BUDGET,
        "open against a truncated response must be bounded, took {elapsed:?}"
    );
    assert!(
        server.hits() >= 1,
        "the browser must have reached the truncating server"
    );
    if let Err(error) = &outcome {
        eprintln!("truncated open reported: {error}");
    }

    let recovered = session
        .open("data:text/html,<p>recovered</p>")
        .await
        .expect("the session must still open a good page");
    assert!(recovered.contains("recovered"));

    server.stop();
    session.shutdown().await;
}

/// A server that goes away mid-session must not poison later navigations.
#[tokio::test]
async fn a_server_that_stops_does_not_poison_later_navigations() {
    if flashbrowse_cdp::test_support::skip_no_chrome() {
        return;
    }
    let server = FaultServer::start(Mode::Serve, SERVE_HTML);
    let mut session = BrowserSession::launch(SessionConfig::default())
        .await
        .expect("launch");
    let first = session
        .open(&server.url())
        .await
        .expect("open the served page");
    assert!(
        first.contains("Fault served"),
        "the first page must load: {first}"
    );
    assert!(
        server.hits() >= 1,
        "the served page must have been requested"
    );

    // `stop` joins the accept thread, so the port is really gone by now.
    server.stop();
    let hits_before_reopen = server.hits();

    // Reopen a path this server never served. Reopening the identical URL
    // proves nothing, because Chrome can answer it from its own cache without
    // contacting anyone; a path that was never requested cannot be cached.
    let never_served = session.open(&format!("{}never-served", server.url())).await;
    assert_eq!(
        server.hits(),
        hits_before_reopen,
        "a stopped server must not be contacted again"
    );
    match &never_served {
        Ok(tree) => assert!(
            !tree.contains("Fault served"),
            "a stopped server must not serve its page again: {tree}"
        ),
        Err(error) => eprintln!("dead-server open reported: {error}"),
    }

    let recovered = session
        .open("data:text/html,<p>recovered</p>")
        .await
        .expect("the session must still open a good page");
    assert!(recovered.contains("recovered"));

    session.shutdown().await;
}
