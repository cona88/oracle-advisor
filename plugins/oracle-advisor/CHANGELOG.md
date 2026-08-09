# Changelog

## 0.2.2

- Gave the primary Oracle MCP server a 300-second startup window so cold `npx`
  startup does not leave it pending or absent from a new thread.
- Gave primary Oracle consultations a 7,200-second tool timeout so browser-model
  runs lasting roughly 70 minutes can complete without a host-side timeout.
- Replaced the old `@steipete/oracle@0.16.1` pin with a checksum-bound runtime
  built from upstream commit `573b6c7d87e8d2ea9556f2a9596585975017e1de`.
  It includes issue #353's Extra High/Pro separation and issue #361's support
  for ChatGPT's new `Advanced` -> `Effort` submenu.
- Added the explicit `pro` browser-effort route for GPT-5.6 Sol. Pro selection
  fails closed if the UI does not confirm it before prompt submission.
- Classified `browser.runtime.promptSubmitted=false` as a pre-submit failure,
  not a running, recoverable, or continuable Oracle turn. Follow-up and browser
  recovery reject it locally without calling Oracle.
- Expanded the regression suite from twenty to twenty-four cases.

## 0.2.1

- Added the local `oracle_recover` MCP tool for stale or unexpected browser
  harvests caused by duplicate ChatGPT tabs sharing one conversation URL.
- Added workspace-bound target inspection that preserves every matching CDP
  target and exposes state, model, turn count, and the last-answer snippet.
- Added fingerprint-bound targeted harvest with `--browser-tab <targetId>` and
  `--no-recover`; it sends no prompt, makes no model call, and never chooses a
  tab from URL alone.
- Added fail-closed checks for changed/closed/not-ready targets, unsafe session
  or target IDs, non-browser sessions, and workspace mismatch.
- Expanded the regression suite from fifteen to twenty cases.

## 0.2.0

- Added the local `oracle_followup` MCP tool for saved Oracle conversations.
- Added workspace-scoped automatic parent selection with explicit session IDs taking precedence.
- Added upstream dry-run preview, single-use approval tokens, and immutable execute plans.
- Bound approvals to prompt, file hashes, child/parent model selection, every effective Oracle config, parent metadata/effective response ID (including model metadata and log fallback), route environment, and timeout.
- Added checked read-only private attachment snapshots to close the workspace-file TOCTOU window.
- Added `--retain-hours 0` to prevent preview or execute from pruning saved sessions.
- Added safe exact-file containment, secret-path exclusions, symlink/junction rejection, absolute Oracle-home enforcement, bounded I/O, cancellation, process-tree timeout, and no automatic retry.
- Added stable child slugs, parent/child lineage reporting, heartbeat notifications, and recovery guidance.
- Added FOLLOWUP skill instructions, privacy disclosure, prior-art attribution, and a fifteen-case regression suite.

## 0.1.0

- Added independent PRE_CODE, POST_CODE, DIAGNOSE, and DECISION workflows.
- Bundled the official `@steipete/oracle@0.16.1` MCP server.
- Added explicit external-sharing, provider-route, cost, browser-control, and local-persistence approval gates.
