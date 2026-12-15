## Keyra 0.3.0

Keyra can now sync your vault across your devices, end-to-end encrypted. The account is optional: you can keep using a local vault, with everything on your computer only.

### ✨ New

- **Keyra account and sync (optional).** Create a free account and your items, folders, subscriptions and attachments sync between your devices. They are encrypted on your device first; the server never sees your master password or the contents of your vault.
  - Connect the vault you already have in **Settings → Account**, or start with an account on first launch.
  - Keep working offline; changes sync when you are back online.
  - Attachment storage on the server is 100 MB per account, up to 50 MB per file.
- **Recovery kit.** Accounts come with a recovery code you can save as a PDF. It is the only way back in if you forget your master password, so store it somewhere safe.
- **Account security.** Two-step verification, a list of signed-in devices you can sign out remotely, master password change and permanent account deletion.
- **Your own server.** Enter a different server address under **Advanced** when you sign up or sign in.
- **SSH keys.** Store private and public keys as their own item type, with key type and fingerprint.
- **Collections.** Group items across folders; an item can be in more than one collection.
- **Duplicate** an item in one click.
- **Linux.** Keyra is now available for 64-bit Linux as a `.deb` package and an AppImage. Windows Hello and auto-type remain Windows only.

### 🔧 Changed

- Redesigned vault: new sidebar with categories, collections and tools, and a new item list and detail view.
- Favorites now have their own place in the sidebar.

### 🔒 Privacy note

With a **local vault**, your vault still never leaves your device. With an **account**, the encrypted vault is stored on the Keyra server, along with your email address and the names of your signed-in devices.

A local vault still has no password recovery; the recovery kit works for accounts only.

### 📦 Download

| Platform | File |
|---|---|
| Windows | `Keyra_0.3.0_x64-setup.exe` |
| macOS (Apple Silicon) | `Keyra_0.3.0_aarch64.dmg` |
| macOS (Intel) | `Keyra_0.3.0_x64.dmg` |
| Linux (Debian, Ubuntu) | `Keyra_0.3.0_amd64.deb` |
| Linux (other) | `Keyra_0.3.0_amd64.AppImage` |
| Browser extension | [Chrome Web Store](https://chromewebstore.google.com/detail/keyra/gjffghmmielhahajjgildpkpdpeikiha) |

> Already on 0.2.0 or 0.2.1? Keyra updates itself the next time it starts; you don't need to download anything. If you turned automatic updates off, it asks you first. We recommend exporting a backup before connecting your vault to an account.
