# Saved-session follow-up contract

Use this contract only when the next question belongs in an existing Oracle conversation. If the goal, provider, project, or decision has materially changed, start a new `consult`.

## Parent selection

Use this order:

1. the exact `sessionId` returned by the preceding Oracle result;
2. a session selected after a narrow `sessions` inspection;
3. automatic selection by `oracle_followup` only when the saved completed leaf matches the exact canonical `workspaceRoot`.

Never infer a parent from the globally newest session. If automatic selection returns an unexpected parent, stop and pass the intended ID explicitly.

## Preview

Call:

```json
{
  "operation": "preview",
  "sessionId": "optional-known-parent",
  "prompt": "new evidence or challenge",
  "workspaceRoot": "absolute workspace root",
  "files": ["optional exact absolute files"],
  "model": "optional child API model",
  "followupModel": "optional multi-model parent branch",
  "timeoutSeconds": 3600
}
```

Preview may resolve session/model metadata and the effective parent response ID, read and hash every effective Oracle config and selected file, and run the pinned Oracle CLI with `--dry-run summary --retain-hours 0`. It creates no Oracle child session, does not prune old sessions, and does not launch or control the browser.

Before asking for approval, show:

- selected parent ID, status, mode, model, completion time, and prompt preview;
- how the parent was selected;
- generated child slug and child model;
- `followupModel` when the parent has multiple API branches;
- exact file paths, sizes, and SHA-256 hashes;
- Oracle dry-run output;
- API provider/cost or browser-control route;
- local and provider persistence;
- approval-token expiry.

## Execute

After explicit approval in the current task, call only:

```json
{
  "operation": "execute",
  "approvalToken": "token returned by preview",
  "confirmLive": true
}
```

Do not repeat the prompt, files, model, or session ID. The server consumes the token before starting the Oracle process, revalidates the bound state, copies approved attachments to checked read-only private temporary files, launches a single pinned CLI continuation using only those copies, waits for it, cleans the copies, and never retries.

## Recovery

- Success: record `childSessionId`; it becomes the preferred parent for the next turn.
- Expired or invalid token: preview again.
- Scope/config/session changed: preview again and show the changed scope.
- Timeout, cancellation, output overflow, nonzero exit, or missing child ID: inspect the upstream `sessions` tool before taking any other action.
- If a matching child is running or completed, recover it. If its delivery state is unknown, do not send the same prompt again without the user's informed decision.

Browser follow-ups reopen the saved ChatGPT conversation and inherit its profile/model. API follow-ups use the selected parent response ID. `followupModel` selects a response from a multi-model parent; it does not select the new child model.
