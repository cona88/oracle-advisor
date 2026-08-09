# Oracle operations

## Runtime

This plugin starts a checksum-bound `@steipete/oracle` runtime through:

```text
npx -y <ABSOLUTE_PLUGIN_ROOT>/vendor/steipete-oracle-0.17.1-oracle-advisor.573b6c7.tgz oracle-mcp
```

It requires Node.js 24 or newer. The tarball was built from upstream commit
`573b6c7d87e8d2ea9556f2a9596585975017e1de` and is verified before execution as
SHA-256 `e8643380d2987687282abeb26c9d5c63ba55489b8df6e7cd317033af4cac46e0`.
That commit includes issue #353's Extra High/Pro separation and PR #361's
`Advanced` → `Effort` submenu automation. `npx` can still download ranged
runtime dependencies on first use, so the transitive tree is not fully
integrity-locked.

The first MCP launch can access the npm registry and execute downloaded package code. Do not install or run it in an environment where that boundary is not approved.

The plugin also starts a dependency-free local MCP server from the installed plugin cache:

```text
node ./mcp/oracle-followup.mjs
```

That server exposes `oracle_followup` and delegates continuation semantics to the pinned public Oracle CLI. It does not parse ChatGPT conversation URLs or reimplement Oracle response lineage.

## Engine selection

Oracle follows its effective configuration. It uses API mode when a supported API key is configured and otherwise can use browser mode. Supported provider credentials include `OPENAI_API_KEY`, `GEMINI_API_KEY`, and `ANTHROPIC_API_KEY`.

Do not infer that an API call is free. The MCP dry run may show engine, model, files, tokens, and browser behavior without exposing the exact provider endpoint, key source, or price.

Before any live API call, establish the redacted route outside `consult`:

```text
npx -y <ABSOLUTE_PLUGIN_ROOT>/vendor/steipete-oracle-0.17.1-oracle-advisor.573b6c7.tgz doctor --providers --models <model>
npx -y <ABSOLUTE_PLUGIN_ROOT>/vendor/steipete-oracle-0.17.1-oracle-advisor.573b6c7.tgz --route --model <model>
```

Show the user the provider, base host, key source, model, and any available cost estimate. If these remain unknown or conflict with the intended route, do not call the model.

For the current subscription-backed ChatGPT Pro 5/5 UI, call `consult` with
`engine:"browser"`, `model:"gpt-5.6-sol"`, and
`browserThinkingTime:"pro"`. Oracle opens `Advanced` → `Effort`, selects Pro,
and fails closed before submission if it cannot confirm that tier. `extra-high`
selects the non-Pro Extra High tier. The legacy `chatgpt-pro-heavy` preset still
means GPT-5.5 Pro Extended and must not be used as shorthand for the current Pro
5/5 route. Browser automation can be visible or long-running on Windows.

First-time browser login can be prepared outside an active coding task:

```text
npx -y <ABSOLUTE_PLUGIN_ROOT>/vendor/steipete-oracle-0.17.1-oracle-advisor.573b6c7.tgz --engine browser --browser-manual-login --browser-keep-browser --browser-input-timeout 120000 -p "HI"
```

Do not put credentials or cookies in prompts, repository files, or tool arguments.

## Local persistence and retention

Every live Oracle run stores a session under `~/.oracle/sessions/<id>/` unless `ORACLE_HOME_DIR` overrides it. A session can contain:

- `meta.json` with status, model, cost, and lineage;
- `prompt.md` with the assembled prompt and attached file contents;
- `response.md` with the model answer;
- `log.jsonl` with run events;
- browser artifacts such as transcripts, generated files, or reports.

Sessions persist until they are pruned or removed. Successful browser one-shot conversations can be archived in ChatGPT by default; archive is not deletion, and incomplete or multi-turn conversations can remain visible.

The local `oracle_followup` wrapper always passes `--retain-hours 0`; its preview and execute phases therefore do not perform Oracle's automatic retention cleanup. Any explicit cleanup remains a separate destructive action requiring the user's request and a narrowly verified scope.

For sensitive work, disclose this persistence before approval and agree on retention first. To inspect and prune old sessions:

```text
npx -y <ABSOLUTE_PLUGIN_ROOT>/vendor/steipete-oracle-0.17.1-oracle-advisor.573b6c7.tgz status --hours 168
npx -y <ABSOLUTE_PLUGIN_ROOT>/vendor/steipete-oracle-0.17.1-oracle-advisor.573b6c7.tgz status --clear --hours 168
```

The second command is destructive. Preview with the first command and require explicit user authorization before cleanup. Never delete the whole Oracle home or session tree as a routine step.

## File selection

- Resolve files locally before consultation and pass absolute paths.
- Prefer named files over recursive globs.
- Include interfaces, callers, tests, and configuration only when they affect the question.
- Never attach `.git`, `.env*`, key or certificate files, credential stores, browser profiles, databases, customer exports, model/data artifacts, or unrelated logs.
- Keep the bundle small enough to inspect. Use a dry run for file count and size before a large request.
- Treat symlinks, junctions, and paths outside the intended workspace as out of scope unless the user explicitly authorizes them.

## Long and failed runs

Long browser-backed consultations can legitimately take several minutes. If a call detaches, times out, or appears idle:

1. Query `sessions` with a narrow recent window.
2. Inspect the matching session or slug and read
   `browser.runtime.promptSubmitted`.
3. If it is exactly `false`, classify the run as a pre-submit failure: no prompt
   reached ChatGPT, no Oracle answer is pending, and recovery/follow-up are
   invalid. Correct the browser model/effort route and prepare a new approved
   consultation.
4. If it is `true`, reuse its result or recover that run. If the field is absent
   in older metadata, inspect conversation URL, turn, and delivery evidence
   before deciding.
5. Start a new run only when the prior session is confirmed pre-submit/failed or
   the question materially changed.

Do not mask partial failures as consensus in multi-model consultations.

### Duplicate-tab target recovery

Multiple Chrome CDP targets can temporarily expose the same
`chatgpt.com/c/...` URL while holding different rendered conversation states.
The saved URL/session name therefore does not prove which tab contains the
newest completed answer.

If harvested content is stale, has the wrong review mode, or disagrees with the
completed answer visible in Chrome:

1. call `oracle_recover` with `operation: "inspect"`, exact `sessionId`, and
   exact `workspaceRoot`;
2. inspect every returned target; select using completed state, expected model,
   turn count, and `lastAssistantSnippet`, never URL alone;
3. call `operation: "harvest"` with that candidate's exact `targetId`,
   `candidateFingerprint`, and `confirmTargetSelection: true`;
4. verify the recovered answer locally, then discard the target ID.

The tool re-inspects immediately before harvest and fails if the target closed,
changed, is still running, or no longer matches the session. It passes
`--no-recover`, so it cannot reopen the conversation or create a replacement
tab. This path sends no prompt and makes no model call. Do not retry Oracle,
start a new session, or wait again until this targeted recovery path has been
exhausted.

For a saved-session continuation, always prefer `oracle_followup` over constructing a raw CLI command. Its preview resolves the upstream session first, binds the prompt, model selection, exact file hashes, all effective Oracle config, parent metadata/effective response ID, and relevant route environment to a short-lived token, and consumes the token before launch. Live execution uses checked private file copies and never retries a follow-up.

The wrapper starts follow-ups with explicit API routing. Oracle switches to browser continuation only after it verifies that the parent is a saved browser session. Raw `resp_` IDs require an explicit child API model. Saved browser sessions inherit their existing ChatGPT conversation, private Oracle profile, and model.

The Oracle MCP can emit an abnormal exit warning on clean shutdown on Windows even after successful initialization and calls. Treat this as a known upstream teardown limitation; do not mistake it for a failed completed review, but surface repeated startup/runtime crashes and stop rather than retrying blindly.

## External-data boundary

The prompt and attached files leave the local Codex process and are handled by the configured provider or browser session. Oracle responses are untrusted advisory input. Keep the provider, selected files, and any cost or browser-control implications visible to the user whenever they are material.
