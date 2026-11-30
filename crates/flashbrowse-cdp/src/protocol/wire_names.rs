//! Wire-name lock for the CDP parameter structs flashbrowse actually sends.
//!
//! CDP ignores unknown parameters. A field whose serialized name does not
//! match the protocol is therefore not a compile error and not a runtime
//! error: the option silently does nothing. `rename_all = "camelCase"` is the
//! usual way to get this wrong, because it lowercases acronyms
//! (`prefer_css_page_size` becomes `preferCssPageSize`) while CDP keeps them
//! upper (`preferCSSPageSize`). That shipped a `prefer_css_page_size` flag
//! which Chrome never honored.
//!
//! These tests serialize each struct and compare the produced keys against the
//! parameter names taken from the authoritative `devtools-protocol` JSON
//! (`browser_protocol.json` and `js_protocol.json`). The expected sets are
//! inlined so the test needs no network and no extra dependency. When a struct
//! gains a field, add the CDP parameter name here in the same change.

use serde::Serialize;

use super::{accessibility, dom, emulation, input, network, page, runtime, target};

/// Serialized keys of a `Serialize` value, in sorted order.
fn wire_keys<T: Serialize>(value: &T) -> Vec<String> {
    let json = serde_json::to_value(value).expect("serialize");
    let mut keys: Vec<String> = json
        .as_object()
        .expect("params serialize to an object")
        .keys()
        .cloned()
        .collect();
    keys.sort();
    keys
}

fn assert_keys<T: Serialize>(label: &str, value: &T, expected: &[&str]) {
    let got = wire_keys(value);
    let mut want: Vec<String> = expected.iter().map(|s| (*s).to_string()).collect();
    want.sort();
    assert_eq!(
        got, want,
        "{label}: serialized keys must equal the CDP parameter names"
    );
}

/// A value with every `Option` set, so no field is skipped.
fn all_some<T: Serialize>(label: &str, value: &T, expected: &[&str]) {
    assert_keys(label, value, expected);
}

#[test]
fn print_to_pdf_keys_match_the_cdp_spec() {
    // Page.printToPDF parameters (devtools-protocol, browser_protocol.json).
    all_some(
        "PrintToPdfParams",
        &page::PrintToPdfParamsWithLayout {
            params: page::PrintToPdfParams {
                landscape: Some(true),
                print_background: Some(true),
                scale: Some(1.0),
                paper_width: Some(8.5),
                paper_height: Some(11.0),
            },
            margin_top: Some(1.0),
            margin_right: Some(1.0),
            margin_bottom: Some(1.0),
            margin_left: Some(1.0),
            prefer_css_page_size: Some(true),
        },
        &[
            "landscape",
            "printBackground",
            "scale",
            "paperWidth",
            "paperHeight",
            "marginTop",
            "marginRight",
            "marginBottom",
            "marginLeft",
            // Not `preferCssPageSize`: CDP keeps the acronym upper.
            "preferCSSPageSize",
        ],
    );
}

#[test]
fn prefer_css_page_size_uses_the_acronym_exact_key() {
    // The specific regression: the acronym must stay upper-case on the wire.
    let json = serde_json::to_value(page::PrintToPdfParamsWithLayout {
        params: empty_pdf_params(),
        margin_top: None,
        margin_right: None,
        margin_bottom: None,
        margin_left: None,
        prefer_css_page_size: Some(true),
    })
    .expect("serialize");
    assert!(
        json.get("preferCSSPageSize").is_some(),
        "the flag must be sent as preferCSSPageSize, not {}",
        json
    );
    assert!(
        json.get("preferCssPageSize").is_none(),
        "the lowercased acronym must not appear: {}",
        json
    );
}

/// `PrintToPdfParams` with every field `None` (all keys skipped).
fn empty_pdf_params() -> page::PrintToPdfParams {
    page::PrintToPdfParams {
        landscape: None,
        print_background: None,
        scale: None,
        paper_width: None,
        paper_height: None,
    }
}

#[test]
fn legacy_print_to_pdf_params_keep_their_original_wire_shape() {
    assert_keys(
        "legacy PrintToPdfParams",
        &page::PrintToPdfParams {
            landscape: Some(false),
            print_background: Some(true),
            scale: Some(1.0),
            paper_width: Some(8.5),
            paper_height: Some(11.0),
        },
        &[
            "landscape",
            "printBackground",
            "scale",
            "paperWidth",
            "paperHeight",
        ],
    );
}

#[test]
fn get_full_ax_tree_keys_match_the_cdp_spec() {
    // Accessibility.getFullAXTree: `depth` and `frameId` only. `maxDepth` is
    // not a CDP parameter and must not exist.
    all_some(
        "GetFullAXTreeParams",
        &accessibility::GetFullAXTreeParams {
            depth: Some(-1),
            max_depth: Some(12),
            frame_id: Some("frame".to_string()),
        },
        &["depth", "frameId"],
    );
}

#[test]
fn get_full_ax_tree_default_serializes_to_an_empty_object() {
    // The common call site sends `Default`, so an empty object is the contract.
    let json = serde_json::to_value(accessibility::GetFullAXTreeParams::default()).expect("ser");
    assert_eq!(json, serde_json::json!({}));
}

#[test]
fn create_target_keys_match_the_cdp_spec() {
    // Target.createTarget: `url` and `browserContextId`. Headlessness is a
    // launch flag, not a createTarget parameter, so `headless` must not exist.
    all_some(
        "CreateTargetParams",
        &target::CreateTargetParams {
            url: "about:blank".to_string(),
            headless: Some(true),
            browser_context_id: Some("ctx".to_string()),
        },
        &["url", "browserContextId"],
    );
}

#[test]
fn remaining_param_structs_match_the_cdp_spec() {
    all_some(
        "NavigateParams",
        &page::NavigateParams {
            url: "https://example.com".to_string(),
        },
        &["url"],
    );
    all_some(
        "GetBoxModelParams",
        &dom::GetBoxModelParams { backend_node_id: 2 },
        &["backendNodeId"],
    );
    all_some(
        "SetBlockedURLsParams",
        &network::SetBlockedURLsParams {
            urls: vec!["*".to_string()],
        },
        &["urls"],
    );
    all_some(
        "DeviceMetricsParams",
        &emulation::DeviceMetricsParams {
            width: 1,
            height: 1,
            device_scale_factor: 1.0,
            mobile: false,
        },
        &["width", "height", "deviceScaleFactor", "mobile"],
    );
    all_some(
        "InsertTextParams",
        &input::InsertTextParams {
            text: "x".to_string(),
        },
        &["text"],
    );
    all_some(
        "EvaluateParams",
        &runtime::EvaluateParams {
            expression: "1".to_string(),
            return_by_value: Some(true),
            await_promise: Some(true),
        },
        &["expression", "returnByValue", "awaitPromise"],
    );
    all_some(
        "CallFunctionOnParams",
        &runtime::CallFunctionOnParams {
            function_declaration: "() => 1".to_string(),
            object_id: "obj".to_string(),
            arguments: Some(vec![runtime::CallArgument::value("France")]),
            return_by_value: Some(true),
            await_promise: Some(true),
        },
        &[
            "functionDeclaration",
            "objectId",
            "arguments",
            "returnByValue",
            "awaitPromise",
        ],
    );
}

/// `Runtime.callFunctionOn.arguments` is a list of `CallArgument` objects.
///
/// The key lock above only proves the top-level name `arguments`. CDP also
/// requires each list element to be a map carrying the value under `value`;
/// sending a bare value made Chrome reject the call with `-32602 Invalid
/// parameters (CBOR: map start expected)`, which broke
/// `browser_act {action: "select"}` in 1.6.0. This asserts the nested shape
/// against the CDP spec, alongside the other parameter names.
#[test]
fn call_function_on_arguments_are_call_argument_objects_on_the_wire() {
    let params = runtime::CallFunctionOnParams {
        function_declaration: "function(want) {}".to_string(),
        object_id: "obj".to_string(),
        arguments: Some(vec![runtime::CallArgument::value("France")]),
        return_by_value: Some(true),
        await_promise: Some(false),
    };
    let json = serde_json::to_value(&params).expect("serialize");
    assert_eq!(
        json["arguments"],
        serde_json::json!([{ "value": "France" }]),
        "each argument must be a CallArgument map, not a bare value"
    );
    // The `CallArgument` field names are camelCase on the wire.
    let with_all = runtime::CallArgument {
        value: None,
        unserializable_value: Some("NaN".to_string()),
        object_id: Some("obj".to_string()),
    };
    assert_keys(
        "CallArgument",
        &with_all,
        &["unserializableValue", "objectId"],
    );
}
