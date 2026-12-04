//! `select(action_id, text)` on Firefox, mirroring the Chrome implementation.
//!
//! A native `<select>` is driven without opening its popup. A framework
//! combobox is opened with a real click, its option list is read from the
//! combobox's own browsing context (including open shadow roots), and the
//! matching option gets a real click. Because the option is always found in
//! the same context as the combobox and the click is dispatched into that same
//! context, its rectangle needs no frame-offset walk.

use super::*;
use crate::session::select_scripts::{
    CLASSIFY_JS, DESCRIBE_JS, FIND_OPTIONS_JS, FOCUS_INPUT_JS, NATIVE_SELECT_JS, VERIFY_JS,
};

use serde::Deserialize;

#[derive(Debug, Deserialize)]
struct NativeOutcome {
    status: String,
    #[serde(default)]
    available: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct OptionRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    #[serde(default)]
    label: String,
    #[serde(default)]
    value: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OptionScan {
    #[serde(default)]
    count: usize,
    #[serde(default)]
    r#match: Option<OptionRect>,
    #[serde(default)]
    available: Vec<String>,
    #[serde(default)]
    has_input: bool,
}

#[derive(Debug, Deserialize)]
struct ComboboxState {
    #[serde(default)]
    expanded: Option<String>,
    #[serde(default)]
    value: String,
}

/// How long to wait for a framework popup to render its options.
const OPTION_WAIT_MS: u64 = 2_000;
/// How many times to type into a filtering combobox before giving up.
const TYPEAHEAD_ROUNDS: usize = 2;

impl BidiSession {
    /// `select(action_id, text)`: choose an option by visible text or value.
    ///
    /// A miss is an error and leaves the selection untouched.
    pub(in crate::session) async fn select(
        &mut self,
        action_id: u32,
        text: &str,
    ) -> Result<String, CoreError> {
        let backend = *self
            .action_map
            .get(&action_id)
            .ok_or(CoreError::ActionNotFound(action_id))?;
        let kind = self
            .call_on_element(backend, CLASSIFY_JS, Vec::new())
            .await?;
        let outcome = match kind.as_str() {
            "native" => self.select_native(action_id, backend, text).await,
            "combobox" => self.select_from_combobox(action_id, backend, text).await,
            _ => Err(CoreError::NotACombobox {
                action_id,
                found: self.describe_element(backend).await,
            }),
        };
        if let Err(error) = outcome {
            // A failed attempt may have opened a popup or typed into the
            // control, so the ids the caller holds no longer describe the page.
            self.abandon_select(action_id, backend).await;
            return Err(error);
        }
        self.post_action_settle(Duration::from_millis(200)).await?;
        self.refresh_title_url().await;
        self.rebuild_tree().await
    }

    /// Dismiss whatever the failed attempt left open and refresh the ids.
    ///
    /// Escape only closes a popup whose page handles Escape; the rebuild is the
    /// part that always holds.
    async fn abandon_select(&mut self, action_id: u32, backend: i64) {
        if let Ok(target) = self.driver.action_target(backend) {
            if let Err(error) = input::press_key(&self.client, &target.context_id, "Escape").await {
                tracing::debug!(target: "flashbrowse_core::session", %error, "could not dismiss the popup after a failed select");
            }
        }
        if let Err(error) = self.rebuild_tree().await {
            tracing::warn!(target: "flashbrowse_core::session", action_id, %error, "could not rebuild the tree after a failed select");
            self.invalidate_tree();
        }
    }

    async fn select_native(
        &self,
        action_id: u32,
        backend: i64,
        text: &str,
    ) -> Result<(), CoreError> {
        let raw = self
            .call_on_element(
                backend,
                NATIVE_SELECT_JS,
                vec![serde_json::json!({ "type": "string", "value": text })],
            )
            .await?;
        let outcome: NativeOutcome = serde_json::from_str(&raw).map_err(|error| {
            CoreError::SelectFailed(format!("could not read the select outcome: {error}"))
        })?;
        match outcome.status.as_str() {
            "ok" => Ok(()),
            "no-match" => Err(CoreError::SelectNoMatch {
                action_id,
                wanted: text.to_string(),
                available: outcome.available.join(", "),
            }),
            other => Err(CoreError::SelectFailed(format!(
                "unexpected select outcome '{other}'"
            ))),
        }
    }

    async fn select_from_combobox(
        &self,
        action_id: u32,
        backend: i64,
        text: &str,
    ) -> Result<(), CoreError> {
        let (context_id, x, y) = self.resolve_action_center(action_id).await?;
        input::click_at(&self.client, &context_id, x, y, 0, 1).await?;
        let deadline = {
            let now = tokio::time::Instant::now();
            now.checked_add(Duration::from_millis(OPTION_WAIT_MS))
                .unwrap_or(now)
        };
        let mut typed_rounds = 0usize;
        // The first scan is the only one that describes what the popup offered
        // before any typing narrowed it, so it is what a no-match reports.
        let mut first_available: Option<Vec<String>> = None;
        loop {
            let scan = self.scan_options(backend, text).await?;
            tracing::debug!(target: "flashbrowse_core::session", action_id, options = scan.count, "scanned a combobox popup");
            if first_available.is_none() {
                first_available = Some(scan.available.clone());
            }
            if let Some(hit) = scan.r#match {
                let px = (hit.x + hit.width / 2.0).round() as i64;
                let py = (hit.y + hit.height / 2.0).round() as i64;
                tracing::debug!(target: "flashbrowse_core::session", label = %hit.label, value = %hit.value, px, py, "clicking a combobox option");
                let before = self.combobox_state(backend).await;
                input::click_at(&self.client, &context_id, px, py, 0, 1).await?;
                return self.confirm_selection(backend, text, before).await;
            }
            if scan.has_input && typed_rounds < TYPEAHEAD_ROUNDS {
                // Type without clicking: the popup is already open and a second
                // click on a toggle-style combobox would close it.
                typed_rounds = typed_rounds.saturating_add(1);
                self.type_into_combobox(action_id, backend, text).await?;
                continue;
            }
            if tokio::time::Instant::now() >= deadline {
                return Err(CoreError::SelectNoMatch {
                    action_id,
                    wanted: text.to_string(),
                    available: first_available.unwrap_or_default().join(", "),
                });
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    /// `false` for the frame offset: the click is dispatched into the
    /// combobox's own context, so the option rectangle is already correct.
    async fn scan_options(&self, backend: i64, text: &str) -> Result<OptionScan, CoreError> {
        let raw = self
            .call_on_element(
                backend,
                FIND_OPTIONS_JS,
                vec![
                    serde_json::json!({ "type": "string", "value": text }),
                    serde_json::json!({ "type": "boolean", "value": false }),
                ],
            )
            .await?;
        serde_json::from_str(&raw).map_err(|error| {
            CoreError::SelectFailed(format!("could not read the option list: {error}"))
        })
    }

    /// The combobox state used to tell a real selection from a missed click.
    async fn combobox_state(&self, backend: i64) -> Option<ComboboxState> {
        let raw = self
            .call_on_element(backend, VERIFY_JS, Vec::new())
            .await
            .ok()?;
        serde_json::from_str(&raw).ok()
    }

    /// Prove the click took effect instead of reporting a silent success.
    async fn confirm_selection(
        &self,
        backend: i64,
        text: &str,
        before: Option<ComboboxState>,
    ) -> Result<(), CoreError> {
        let Some(after) = self.combobox_state(backend).await else {
            return Err(CoreError::SelectFailed(
                "could not read the combobox state after clicking the option".to_string(),
            ));
        };
        let closed = after.expanded.as_deref() != Some("true");
        let changed = before.as_ref().is_some_and(|b| b.value != after.value);
        tracing::debug!(target: "flashbrowse_core::session", expanded = ?after.expanded, value = %after.value, "combobox state after selecting an option");
        if closed || changed {
            return Ok(());
        }
        let rescan = self.scan_options(backend, text).await?;
        if rescan.r#match.is_none() {
            return Ok(());
        }
        Err(CoreError::SelectFailed(format!(
            "the option click did not take effect: the popup is still open, the combobox value is still {:?}, and the option is still listed",
            after.value
        )))
    }

    /// Focus the editable control and type, without clicking.
    async fn type_into_combobox(
        &self,
        action_id: u32,
        backend: i64,
        text: &str,
    ) -> Result<(), CoreError> {
        let target = self
            .driver
            .action_target(backend)
            .map_err(|_| CoreError::NoBoxModel(action_id))?;
        let focused = self
            .call_on_element(backend, FOCUS_INPUT_JS, Vec::new())
            .await?;
        if focused != "ok" {
            return Err(CoreError::SelectFailed(
                "the combobox has no editable input to type into".to_string(),
            ));
        }
        input::press_key(&self.client, &target.context_id, "Control+a").await?;
        input::press_key(&self.client, &target.context_id, "Backspace").await?;
        input::type_text(&self.client, &target.context_id, text).await?;
        Ok(())
    }

    /// Run a function against a resolved element and return its JSON string.
    async fn call_on_element(
        &self,
        backend: i64,
        function_declaration: &str,
        arguments: Vec<Value>,
    ) -> Result<String, CoreError> {
        let result = self
            .driver
            .call_backend_function(backend, function_declaration, arguments)
            .await?;
        result.value.as_str().map(str::to_string).ok_or_else(|| {
            CoreError::SelectFailed("page script returned no string result".to_string())
        })
    }

    /// A short description of what the target actually is, for the error.
    async fn describe_element(&self, backend: i64) -> String {
        self.call_on_element(backend, DESCRIBE_JS, Vec::new())
            .await
            .unwrap_or_else(|_| "unknown".to_string())
    }
}
