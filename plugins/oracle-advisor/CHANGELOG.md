# Changelog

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
