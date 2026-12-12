pub mod account;
mod attachments;
mod browser;
mod clipboard;
mod hello;
mod shell;
mod vault;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default();
    // A second launch (e.g. while Keyra sits in the tray) focuses the running window.
    // Skipped when the debug-only KEYRA_DATA_DIR override is set, so two dev instances
    // with separate data dirs can run side by side for sync testing.
    if vault::data_dir_override().is_none() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }));
    }
    builder
        .plugin(shell::shortcut_plugin())
        .plugin(shell::autostart_plugin())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(vault::VaultState::default())
        .manage(account::commands::AccountNet::default())
        .manage(shell::ShellState::default())
        .manage(browser::BrowserState::default())
        .setup(|app| Ok(shell::setup(app)?))
        .on_window_event(shell::on_window_event)
        .invoke_handler(tauri::generate_handler![
            vault::vault_status,
            vault::vault_create,
            vault::vault_unlock,
            vault::vault_lock,
            vault::vault_save,
            vault::vault_change_password,
            vault::vault_export,
            vault::vault_import,
            vault::vault_delete,
            vault::vault_backup_auto,
            vault::read_text_file,
            vault::vault_retire,
            vault::vault_keep_aside,
            vault::write_pdf_file,
            clipboard::clipboard_clear_if,
            account::cache::account_status,
            account::cache::account_unlock,
            account::cache::account_save,
            account::cache::account_forget,
            account::commands::account_signup_start,
            account::commands::account_signup_finish,
            account::commands::account_login,
            account::commands::account_login_2fa,
            account::commands::account_relogin,
            account::commands::account_request,
            account::commands::account_logout,
            account::commands::account_change_password,
            account::commands::account_rotate_kit,
            account::commands::account_2fa_setup,
            account::commands::account_2fa_enable,
            account::commands::account_2fa_disable,
            account::commands::account_delete_start,
            account::commands::account_delete,
            account::commands::account_recover_start,
            account::commands::account_recover_finish,
            account::commands::account_delete_request,
            account::commands::account_export,
            account::records::account_seal_records,
            account::records::account_open_records,
            account::files::account_attachment_add,
            account::files::account_attachment_save,
            account::files::account_attachment_upload,
            account::files::account_attachment_download,
            account::files::account_attachment_remove,
            account::files::account_attachment_list,
            account::files::attachments_convert_legacy,
            account::files::account_attachment_local_ids,
            account::leftovers::account_leftovers,
            account::leftovers::account_leftover_delete,
            account::leftovers::account_backup_auto,
            hello::hello_status,
            hello::hello_enable,
            hello::hello_disable,
            hello::hello_unlock,
            attachments::attachment_add,
            attachments::attachment_save,
            attachments::attachment_delete,
            shell::shell_configure,
            shell::autotype,
            browser::browser_configure,
            browser::browser_reply,
            browser::browser_clients,
            browser::browser_revoke,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
