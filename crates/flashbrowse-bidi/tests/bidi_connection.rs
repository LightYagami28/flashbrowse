use flashbrowse_bidi::launcher::{find_firefox, launch_connected_firefox, FirefoxLaunchOptions};
use flashbrowse_bidi::protocol::{browsing_context, script, session};
use flashbrowse_bidi::BidiClient;

fn firefox_available(test_name: &str) -> bool {
    match find_firefox(None) {
        Ok(_) => true,
        Err(error) if std::env::var("FLASHBROWSE_REQUIRE_FIREFOX").as_deref() == Ok("1") => {
            panic!("{test_name} requires Firefox, but discovery failed: {error:?}");
        }
        Err(error) => {
            eprintln!("skipping {test_name}: Firefox not found ({error:?})");
            false
        }
    }
}

#[tokio::test]
async fn live_firefox_bidi_round_trip_and_reattach() -> anyhow::Result<()> {
    if !firefox_available("live_firefox_bidi_round_trip_and_reattach") {
        return Ok(());
    }

    let (mut firefox, client) = launch_connected_firefox(FirefoxLaunchOptions {
        headless: true,
        persistent: true,
        ..Default::default()
    })
    .await?;

    let status = session::status(&client).await?;
    assert!(status.ready);

    let new_sess = session::new(&client).await?;
    assert!(!new_sess.session_id.is_empty());

    let tree = browsing_context::get_tree(&client, None, None).await?;
    let ctx = tree.first().expect("initial Firefox tab").context.clone();

    browsing_context::navigate(
        &client,
        &ctx,
        "data:text/html,<h1 id='h'>BiDi Works</h1>",
        "complete",
    )
    .await?;

    let eval = script::evaluate(
        &client,
        &ctx,
        "document.getElementById('h').textContent",
        false,
    )
    .await?;
    assert_eq!(eval.value, "BiDi Works");

    // Simulate persistent detach + re-attach across CLI invocations.
    let ws_url = firefox.ws_url().to_string();
    session::end(&client).await?;
    client.shutdown();

    let client2 = BidiClient::connect(&ws_url).await?;
    session::new(&client2).await?;
    let tree2 = browsing_context::get_tree(&client2, None, None).await?;
    assert_eq!(tree2.len(), 1);
    let eval2 = script::evaluate(
        &client2,
        &tree2[0].context,
        "document.getElementById('h').textContent",
        false,
    )
    .await?;
    assert_eq!(eval2.value, "BiDi Works");

    session::end(&client2).await?;
    client2.shutdown();
    firefox.shutdown().await;
    Ok(())
}
