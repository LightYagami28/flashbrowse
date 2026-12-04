//! WebDriver BiDi `storage` domain (`getCookies`, `setCookie`, `deleteCookies`).

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::error::BidiError;
use crate::transport::BidiClient;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CookieValue {
    #[serde(rename = "type")]
    pub kind: String,
    pub value: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BidiCookie {
    pub name: String,
    pub value: CookieValue,
    pub domain: String,
    pub path: String,
    #[serde(default)]
    pub size: Option<u64>,
    #[serde(default)]
    pub http_only: bool,
    #[serde(default)]
    pub secure: bool,
    #[serde(default)]
    pub same_site: Option<String>,
    #[serde(default)]
    pub expiry: Option<f64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GetCookiesResponse {
    cookies: Vec<BidiCookie>,
}

pub async fn get_cookies(
    client: &BidiClient,
    user_context: Option<&str>,
) -> Result<Vec<BidiCookie>, BidiError> {
    let mut params = Map::new();
    if let Some(uc) = user_context {
        params.insert(
            "partition".into(),
            json!({ "type": "storageKey", "userContext": uc }),
        );
    }
    let res: GetCookiesResponse = client
        .send_typed("storage.getCookies", &Value::Object(params))
        .await?;
    Ok(res.cookies)
}

pub async fn set_cookie(
    client: &BidiClient,
    cookie: Value,
    user_context: Option<&str>,
) -> Result<(), BidiError> {
    let mut params = Map::from_iter([("cookie".into(), cookie)]);
    if let Some(uc) = user_context {
        params.insert(
            "partition".into(),
            json!({ "type": "storageKey", "userContext": uc }),
        );
    }
    let _: Value = client
        .send("storage.setCookie", Value::Object(params))
        .await?;
    Ok(())
}

pub async fn delete_cookies(
    client: &BidiClient,
    user_context: Option<&str>,
) -> Result<(), BidiError> {
    let mut params = Map::new();
    if let Some(uc) = user_context {
        params.insert(
            "partition".into(),
            json!({ "type": "storageKey", "userContext": uc }),
        );
    }
    let _: Value = client
        .send("storage.deleteCookies", Value::Object(params))
        .await?;
    Ok(())
}
