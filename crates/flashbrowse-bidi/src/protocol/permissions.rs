//! WebDriver BiDi `permissions` domain (`setPermission`).

use serde_json::{json, Value};

use crate::error::BidiError;
use crate::transport::BidiClient;

pub async fn set_permission(
    client: &BidiClient,
    name: &str,
    state: &str,
    origin: &str,
    user_context: Option<&str>,
) -> Result<(), BidiError> {
    let mut params = serde_json::Map::from_iter([
        ("descriptor".into(), json!({ "name": name })),
        ("state".into(), json!(state)),
        ("origin".into(), json!(origin)),
    ]);
    if let Some(uc) = user_context {
        params.insert("userContext".into(), json!(uc));
    }
    let _: Value = client
        .send("permissions.setPermission", Value::Object(params))
        .await?;
    Ok(())
}
