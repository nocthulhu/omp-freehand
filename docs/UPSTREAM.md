# Upstream integration requests (drafts, not submitted)

The plugin works through documented tool registration, context hooks and native UI surfaces; no core patches are included. These notes are proposed contracts for future OMP versions, drafted from what the plugin currently has to work around. Check existing issues and reproduce on a current release before filing any of them.

## 1. Native, reversible context-edit bridge for extensions

An explicit, user-authorized, provider-aware API to enumerate and project eligible historical assistant/tool blocks using stable native identifiers; preview, apply and restore without editing the persisted raw journal. Native validation should own signed thinking/replay constraints, checkpoints, branch boundaries, compaction and cache implications, with typed outcomes when an edit is rejected or no longer active. No direct provider payload rewriting.

## 2. Recursive recorded usage and coverage facade

A read-only session-scoped snapshot distinguishing own calls, auxiliary calls and completed/in-flight task descendants, with exact linkage and per-field coverage. Distinguish unavailable or zero-filled provider usage from actual zero values, expose lifecycle and accounting scope, and avoid double-counting task aggregates and inherited fork history. No credentials, global scans or synthetic billing estimates.

## 3. Plugin settings bridge and deep link

A stable extension-scoped read-only effective plugin settings API with scoped change notifications, plus a native command/UI deep link to the installed plugin's settings page. Persistent changes should route through the native settings writer with explicit operator authorization, with documented global/project/profile precedence and RPC/print behavior. Today the plugin reads settings through the exported plugin loader or the native CLI fallback at startup and reload, and never edits lockfiles.

## 4. Provider-neutral effective tool exposure diagnostic

A read-only snapshot distinguishing selected, essential and discoverable tools, mounted commands, and actual effective request exposure, without dumping raw request bodies or credentials. Include provider, model and request identity, and unsupported/unknown states. Diagnostics must not bypass approval or invoke hidden tools.

## 5. Optional native presentation and event contracts

Stable support for extension-scoped status, dialogs, widgets, optional shortcut registration with conflict reporting, and renderer/presenter registration without replacing core transcript rendering, plus plugin settings notifications. Headless sessions must remain non-interactive. Add teardown/invalidation semantics on session/model/branch transitions; avoid custom polling and forced UI.
