//! WebDriver BiDi `emulation` domain.

use serde_json::{json, Value};

use crate::error::BidiError;
use crate::transport::BidiClient;

pub async fn set_timezone_override(
    client: &BidiClient,
    context: &str,
    timezone: Option<&str>,
) -> Result<(), BidiError> {
    let _: Value = client
        .send(
            "emulation.setTimezoneOverride",
            json!({
                "contexts": [context],
                "timezone": timezone,
            }),
        )
        .await?;
    Ok(())
}

pub async fn set_locale_override(
    client: &BidiClient,
    context: &str,
    locale: Option<&str>,
) -> Result<(), BidiError> {
    let _: Value = client
        .send(
            "emulation.setLocaleOverride",
            json!({
                "contexts": [context],
                "locale": locale,
            }),
        )
        .await?;
    Ok(())
}

pub async fn set_geolocation_override(
    client: &BidiClient,
    context: &str,
    coordinates: Option<(f64, f64, f64)>,
) -> Result<(), BidiError> {
    let coords = match coordinates {
        Some((latitude, longitude, accuracy)) => json!({
            "latitude": latitude,
            "longitude": longitude,
            "accuracy": accuracy,
        }),
        None => Value::Null,
    };
    let _: Value = client
        .send(
            "emulation.setGeolocationOverride",
            json!({
                "contexts": [context],
                "coordinates": coords,
            }),
        )
        .await?;
    Ok(())
}

pub async fn set_user_agent_override(
    client: &BidiClient,
    contexts: Option<&[&str]>,
    user_agent: Option<&str>,
) -> Result<(), BidiError> {
    let mut params = serde_json::Map::from_iter([("userAgent".into(), json!(user_agent))]);
    if let Some(contexts) = contexts {
        params.insert("contexts".into(), json!(contexts));
    }
    let _: Value = client
        .send("emulation.setUserAgentOverride", Value::Object(params))
        .await?;
    Ok(())
}
