# Upstream integration requests (drafts, not submitted)

The package works through supported tool registration, context hooks and native UI surfaces. No core patches are included. Submit requests only after reproducing on the installed OMP version and checking existing issues. These are proposed contracts, not currently advertised APIs.

## 1. Native, reversible Shake bridge for extensions
Request an explicit user-authorized, provider-aware API to enumerate and project eligible historical assistant/tool blocks using stable native identifiers; preview, apply, and restore without editing the persisted raw journal. Native validation should own signed thinking/replay constraints, checkpoints, branch boundaries, compaction and cache implications. Include typed outcomes when an edit is rejected or no longer active. No direct provider payload rewriting.

## 2. Recursive recorded usage and coverage facade
Request a read-only session-scoped native snapshot that distinguishes own calls, auxiliary calls and completed/in-flight task descendants, with exact linkage and per-field coverage. Distinguish unavailable/zero-filled provider usage from actual zero values. Expose lifecycle and accounting scope; avoid double-counting task aggregate usage and inherited fork history. No credentials, global scans or synthetic billing estimates.

## 3. Plugin settings bridge and deep link
Request a stable extension-scoped read-only effective plugin settings API plus scoped change notifications, and a native command/UI deep link to the installed plugin settings page. Persistent changes should route through the native settings writer with explicit operator authorization. Document global/project/profile precedence and RPC/print behavior. V40 uses the exported plugin loader or native CLI fallback; it does not edit lockfiles.

## 4. Provider-neutral effective tool exposure diagnostic
Request a read-only snapshot that distinguishes selected/essential/discoverable tools, mounted commands, and actual effective request exposure (without dumping raw request bodies or credentials). Include provider, model and request identity, and unsupported/unknown states. Do not let diagnostics bypass approval or invoke hidden tools.

## 5. Optional native presentation and event contracts
Request stable support for extension-scoped status, dialogs, widgets, optional shortcut registration with conflict reporting, renderer/presenter registration without replacing core transcript rendering, and plugin settings notifications. Headless sessions must remain non-interactive. Add teardown/invalidation semantics on session/model/branch transitions. Avoid custom polling and forced UI.
