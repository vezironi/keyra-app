//! Clipboard checks done in Rust, so the webview never needs clipboard read permission.

use tauri::AppHandle;
use tauri_plugin_clipboard_manager::ClipboardExt;
use zeroize::Zeroizing;

/// Clears the clipboard via `clear` only if `read` returns exactly `expected`. The read copy
/// is zeroized; an unreadable clipboard (empty, or not text) is left alone.
fn clear_if(read: impl FnOnce() -> Result<String, String>, clear: impl FnOnce() -> Result<(), String>, expected: &str) -> Result<bool, String> {
    let Ok(current) = read().map(Zeroizing::new) else { return Ok(false) };
    if current.as_str() != expected {
        return Ok(false);
    }
    clear()?;
    Ok(true)
}

/// Clears the clipboard if it still holds `expected` (e.g. the recovery code copied a
/// minute ago); something the user copied since is left alone. Returns whether it cleared.
#[tauri::command]
pub fn clipboard_clear_if(app: AppHandle, expected: String) -> Result<bool, String> {
    let expected = Zeroizing::new(expected);
    let clip = app.clipboard();
    clear_if(|| clip.read_text().map_err(|e| e.to_string()), || clip.clear().map_err(|e| e.to_string()), &expected)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    #[test]
    fn clears_only_when_the_clipboard_still_holds_the_value() {
        let cleared = Cell::new(false);
        let clip = RefCell::new("ABCD-EFGH".to_string());
        let clear = || {
            cleared.set(true);
            clip.borrow_mut().clear();
            Ok(())
        };
        assert_eq!(clear_if(|| Ok(clip.borrow().clone()), clear, "ABCD-EFGH"), Ok(true));
        assert!(cleared.get());
        assert_eq!(clip.borrow().as_str(), "");

        let cleared = Cell::new(false);
        let clear = || {
            cleared.set(true);
            Ok(())
        };
        assert_eq!(clear_if(|| Ok("something else".to_string()), clear, "ABCD-EFGH"), Ok(false));
        assert!(!cleared.get());
    }

    #[test]
    fn an_unreadable_clipboard_is_left_alone() {
        let cleared = Cell::new(false);
        let clear = || {
            cleared.set(true);
            Ok(())
        };
        assert_eq!(clear_if(|| Err("no text".to_string()), clear, "x"), Ok(false));
        assert!(!cleared.get());
    }
}
