# Changelog

## 8.0.9

- Fixed false-positive approval clicks on normal share buttons: approval clues now ignore the target button's own text, and "共享页面 / share page" needs an explicit approval clue or a paired "不分享" button (generic cancel/close no longer qualifies).
- Mobile script bumped to `7.4.6-mobile` with the same share-button rule.

## 8.0.8

- Renamed the userscript and panel to "Muse 自动审批 + 自动填密码"; the credential tab is now "自动填密码".
- Persist the credential handled count in GM storage (`muse_rpc_cred_stats_v1`) so it survives page refresh; right-click reset is persisted too.
- Added demo GIF and panel screenshots to the README.

## 8.0.6

- Added login-method chooser fallback: when a Secure Credential Store card offers "Continue with Google" and "Account and password", the script selects the password option (only when credentials are configured and DOM fallback is enabled).
- Strengthened right-click/menu protection: DOM approval clicks pause for 2.5 seconds after a context menu event, skip while a menu is open, and exclude header/footer/toolbar plus context-menu items.
- Mobile script bumped to `7.4.5-mobile` with the same menu protection.

## 8.0.5

- Approval DOM fallback now ignores dropdown / context menu items (`role=menu`, `role=listbox`, Radix menu content and submenu content), so opening a "更多" menu no longer causes the script to auto-select a menu entry.
- Mobile script bumped to `7.4.4-mobile` with the same menu exclusion and canonical update URLs.

## 8.0.4

- Stop calling `widgets.credential_capture_completed` for ordinary `credentials_vault` cards (they have no `approval_id`); removes the recurring `missing field approval_id` warning.
- Only inline approval cards with an `approval_id` trigger the completion callback.

## 8.0.3

- Fix `widgets.credential_capture_completed` payload to match the server schema (`approval_id` / `credential_id` only).
- Extract `approval_id` from widget metadata.

## 8.0.2

- Fix cross-session credential capture regression: always query the main channel with `chat.history({ limit: 60 })` (no `session_id`), which carries main-session events.
- Rotate through up to 30 other sessions (4 per poll) instead of only the six most recent.
- Scan full history events recursively, including JSON string payloads and `node.url`.
- Increase history limits: current 50, main session 60, other sessions 30, main channel 60.

## 8.0.1

- Recognize credential cards from widget metadata (`credentials_vault` action, `capture`, `page_url`, `captureContext`) rather than requiring a literal `/connect/browser-credentials` URL string.
- Recognize `credential_capture_completed` state.
- Raise history fetch limits.

## 8.0.0

- Merge the v7.4.0 approval engine and the v2.4.0 credential engine into one userscript.
- Unified HatchRpc discovery/call layer with page-realm argument sanitization and candidate fallback.
- Unified lifecycle/teardown, single pill UI with three-tab panel, drag, right-click counter reset, custom thin scrollbars.
- Credential storage keeps GM keys; legacy v7.4 localStorage credentials migrate automatically.

## 7.4.0

- Approval engine: RPC-first polling with `allow_always → allow_once → allow` fallback, reconciliation after decisions, DOM fallback with five button tiers, approval-context checks and click-outcome verification.

