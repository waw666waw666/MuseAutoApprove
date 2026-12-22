# Muse Auto Approve + AutoFill Passwords

<p align="center">
  <img src="icons/icon128.png" alt="Muse Auto Approve Logo" width="96" height="96" />
</p>

<p align="center">
  <a href="README.md">简体中文</a> · <b>English</b>
</p>

<p align="center">
  <b>Automation userscript for <a href="https://muse.ai">Muse.ai</a> approvals and browser credential capture</b><br>
  Approvals: RPC-first + DOM/Shadow DOM fallback<br>
  Credentials: silent HatchRpc capture, cross-session history scan + stealth DOM fallback<br>
  Single draggable pill · three-tab panel · thin custom scrollbars
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Version-8.0.9-emerald?style=flat-square" alt="Version" />
  <img src="https://img.shields.io/badge/Manifest-V3-blue?style=flat-square" alt="Manifest V3" />
  <img src="https://img.shields.io/badge/Tampermonkey-Supported-green?style=flat-square" alt="Tampermonkey" />
  <img src="https://img.shields.io/badge/License-MIT-purple?style=flat-square" alt="License" />
</p>

---

## Demo

![Muse Auto Approve + AutoFill Passwords demo](assets/demo.gif)

<p align="center">
  <img src="assets/screenshot-approval.png" alt="Approval panel" width="300" />
  <img src="assets/screenshot-autofill.png" alt="AutoFill panel" width="300" />
</p>

---

## Features

- **Approval protocol engine (primary)**: discovers the active `HatchRpc` through the React Fiber tree, polls `egress.approvals`, decides with the `allow_always → allow_once → allow` chain, and counts an approval only after reconciliation confirms it left the pending list. Includes timeouts, error classification, and exponential backoff.
- **Approval DOM fallback**: when the protocol is unavailable, walks page and Shadow DOM for approval buttons, uses five priority tiers plus approval-context validation (the target button's own text never counts as approval evidence), and verifies the click outcome before counting. Dropdown/context-menu items (`role=menu`, `role=listbox`, Radix menu/submenu content) are excluded, and DOM clicks pause for 2.5s after a right-click or while a menu is open. Plain "share page" buttons require explicit approval evidence or a paired "don't share" button.
- **Credential protocol engine (cross-session)**: reads `sessions.list` and `chat.history` for the current chat, the main channel (`channel: all`, which carries main-session events), and up to 30 other sessions in a 4-per-poll rotation. Extracts `credentials_vault` actions, `capture`, `page_url`, `captureContext`, and `capture_authorization` metadata, then calls `credentials.capture` (full request with automatic minimal-payload fallback). Cards created in the main chat or other sessions are handled without switching tabs.
- **Credential DOM fallback**: fills and submits open credential dialogs when the protocol fails or the user opens one manually; stealth mode hides the dialog during automated fallback and reveals it after 3.5s. On Secure Credential Store login-method cards (Continue with Google / Account and password), it selects the password option and never clicks Google.
- **Deduplication and completion**: matches both card key and `page_url`, uses in-flight guards and cooldowns, recognizes `credential_capture_completed`, and never re-submits completed cards.
- **One unified UI**: pill with approval/credential counts; left-click opens the three-tab panel (Approval / Credentials / Logs); right-click clears counters only; hold to drag and persist position; `Alt+P` toggles the panel, `Esc` closes it.

---

## Installation

### Option 1: Tampermonkey (recommended)

1. Install [Tampermonkey](https://www.tampermonkey.net/) and enable "Allow User Scripts" for the extension in Chrome.
2. Disable older scripts (`Muse Auto Approve` 7.x and the standalone credential script 2.x) to avoid duplicate instances.
3. Open [`muse-auto-approve.user.js`](./muse-auto-approve.user.js), copy the full source from the Raw view, and install it.
4. Save with `Ctrl+S` and refresh `https://muse.ai/`.
5. Left-click the pill → **自动填密码** (AutoFill Passwords) → enter the account/password used for test cards → **保存并扫描**.
6. The panel title should show `v8.0.9`.

Refreshing the page after updating the script is required; otherwise the old in-memory version keeps running.

> **Mobile version**: [`muse-auto-approve-mobile.user.js`](./muse-auto-approve-mobile.user.js) provides touch-friendly approval controls (tap for details, double-tap to toggle, long-press to reset). It currently covers approvals only, not credential capture, and requires a userscript manager in the mobile browser. Mobile adaptation contributed by [@CurelM](https://github.com/CurelM) in issue #1.

### Option 2: Chrome extension (developer mode)

1. Clone/download this repository.
2. Open `chrome://extensions/`, enable Developer mode, and choose **Load unpacked** for the repository directory.
3. `content.js` shares the same body as the userscript; without `GM_*` storage the credential config/records fall back to page localStorage with the `__muse_cred__` prefix.

---

## UI

| Action | Behavior |
| :--- | :--- |
| Left-click pill | Toggle panel |
| Drag pill | Move and persist position |
| Right-click pill | Reset counters (keeps processed-card records) |
| `Alt+P` / `Esc` | Toggle / close panel |

Tabs: **自动审批** (enable, decision tier, protocol state, counters), **自动填密码** (credentials, toggles, scan), **日志** (self-test, reset processed cards, copy logs).

---

## Storage keys

| Key | Location | Purpose |
| :--- | :--- | :--- |
| `muse_auto_approve_v7` | page localStorage | approval state, counters, pill position, decision tier |
| `muse_rpc_cred_cfg_v2` | GM storage (localStorage fallback) | credential account/password and toggles |
| `muse_rpc_cred_done_v22` | same | processed card records and skip reasons |
| `muse_rpc_cred_stats_v1` | same | cumulative credential count (persists across refresh and right-click reset) |
| `muse_rpc_cred_pos_v2` | same | legacy pill position |
| `__muse_cred__*` | page localStorage (only without GM) | fallback credential storage |

Passwords are never written to logs, console output, or error messages; logs contain URLs and status only.

---

## Notes / limitations

- RPC endpoints are internal to the Muse frontend and may change.
- Cross-session capture depends on card metadata in `chat.history`; truncated or cleaned history may miss cards.
- DOM fallback only works for cards rendered on the current page.
- The script runs only on `muse.ai` and `*.muse.ai`.
- An approval may be handled by both the protocol and DOM engines; the approval counter can occasionally over-count, without affecting the approval result.

---

## Testing

```bash
node --test tests/auto-approve.test.mjs
```

---

## License

[MIT](./LICENSE)




