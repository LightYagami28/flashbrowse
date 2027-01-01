//! Key name -> CDP key event mapping.
//!
//! `Input.dispatchKeyEvent` wants the key *value* in `key` and the DOM
//! `KeyboardEvent.code` in `code` (e.g. "a" -> "KeyA"). Sending the key
//! name in `code` breaks layout-dependent keys.

/// A resolved key: value, DOM code and (optional) virtual key code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeySpec {
    /// `KeyboardEvent.key`
    pub key: String,
    /// `KeyboardEvent.code`
    pub code: String,
    /// `windowsVirtualKeyCode` (Windows/Linux)
    pub vk: Option<i64>,
}

/// Resolve a user-facing key name ("Enter", "a", "ArrowDown", ...).
pub fn resolve(key: &str) -> Option<KeySpec> {
    let k = key.trim();
    if k.is_empty() {
        return None;
    }
    if let Some(spec) = named_key(k) {
        return Some(spec);
    }
    single_char_key(k)
}

const NAMED_KEYS: &[(&str, &str, &str, i64)] = &[
    ("Enter", "Enter", "Enter", 13),
    ("Return", "Enter", "Enter", 13),
    ("Tab", "Tab", "Tab", 9),
    ("Escape", "Escape", "Escape", 27),
    ("Esc", "Escape", "Escape", 27),
    ("Backspace", "Backspace", "Backspace", 8),
    ("Delete", "Delete", "Delete", 46),
    ("Del", "Delete", "Delete", 46),
    ("Space", " ", "Space", 32),
    (" ", " ", "Space", 32),
    ("ArrowUp", "ArrowUp", "ArrowUp", 38),
    ("Up", "ArrowUp", "ArrowUp", 38),
    ("ArrowDown", "ArrowDown", "ArrowDown", 40),
    ("Down", "ArrowDown", "ArrowDown", 40),
    ("ArrowLeft", "ArrowLeft", "ArrowLeft", 37),
    ("Left", "ArrowLeft", "ArrowLeft", 37),
    ("ArrowRight", "ArrowRight", "ArrowRight", 39),
    ("Right", "ArrowRight", "ArrowRight", 39),
    ("PageUp", "PageUp", "PageUp", 33),
    ("PageDown", "PageDown", "PageDown", 34),
    ("Home", "Home", "Home", 36),
    ("End", "End", "End", 35),
    ("Shift", "Shift", "ShiftLeft", 16),
    ("Control", "Control", "ControlLeft", 17),
    ("Ctrl", "Control", "ControlLeft", 17),
    ("Alt", "Alt", "AltLeft", 18),
    ("Meta", "Meta", "MetaLeft", 91),
    ("Command", "Meta", "MetaLeft", 91),
    ("Cmd", "Meta", "MetaLeft", 91),
];

fn named_key(k: &str) -> Option<KeySpec> {
    NAMED_KEYS
        .iter()
        .find(|(name, _, _, _)| *name == k)
        .map(|(_, key, code, vk)| spec(key, code, *vk))
}

fn spec(key: &str, code: &str, vk: i64) -> KeySpec {
    KeySpec {
        key: key.into(),
        code: code.into(),
        vk: Some(vk),
    }
}

fn single_char_key(k: &str) -> Option<KeySpec> {
    let mut chars = k.chars();
    let c = chars.next()?;
    if chars.next().is_some() {
        return None;
    }
    if c.is_ascii_alphabetic() {
        let upper = c.to_ascii_uppercase();
        return Some(KeySpec {
            key: c.to_string(),
            code: format!("Key{upper}"),
            vk: Some(upper as i64),
        });
    }
    if c.is_ascii_digit() {
        return Some(KeySpec {
            key: c.to_string(),
            code: format!("Digit{c}"),
            vk: Some(c as i64),
        });
    }
    None
}

#[cfg(test)]
mod tests {
    use super::resolve;

    #[test]
    fn named_keys() {
        let e = resolve("Enter").unwrap();
        assert_eq!(e.key, "Enter");
        assert_eq!(e.code, "Enter");
        assert_eq!(e.vk, Some(13));
    }

    #[test]
    fn letters_use_dom_code() {
        let a = resolve("a").unwrap();
        assert_eq!(a.code, "KeyA");
        assert_eq!(a.key, "a");
        assert_eq!(a.vk, Some(65));
        let z = resolve("Z").unwrap();
        assert_eq!(z.code, "KeyZ");
        assert_eq!(z.key, "Z");
    }

    #[test]
    fn digits_use_digit_code() {
        let d = resolve("7").unwrap();
        assert_eq!(d.code, "Digit7");
        assert_eq!(d.vk, Some(55));
    }

    #[test]
    fn rejects_empty_and_multi_char() {
        assert!(resolve("").is_none());
        assert!(resolve("   ").is_none());
        assert!(resolve("Ctrl+C").is_none());
    }
}
