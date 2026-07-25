# Privacy, cost, and persistence

Oracle Advisor is a local workflow wrapper. It does not operate a cloud service, but a live consultation invokes the configured upstream Oracle route.

## Before a live consultation

Codex must show and obtain explicit approval for:

- the exact selected paths and file count;
- estimated token size;
- engine and model;
- API provider, base host, key source, and available cost estimate, or a clear `UNKNOWN` block;
- whether a visible browser can be launched or controlled;
- the local session-persistence behavior.

Implicit skill activation is limited to local preparation and dry-run. It cannot authorize a live external call.

`oracle_followup` uses a two-phase contract. Preview is local and returns a single-use in-memory token. Execute accepts only that token plus `confirmLive:true`; it rejects changed files, effective Oracle config, parent metadata/effective response ID, or relevant provider-route environment after preview. The token expires after 20 minutes and is lost when the MCP process restarts.

## External processing

The prompt and selected file contents are sent to the provider selected by the effective Oracle configuration or to the signed-in browser service. Provider retention, training, billing, and workspace policies remain those of that provider and account.

Do not submit secrets, credentials, private keys, customer data, regulated data, or proprietary code unless the user has explicitly approved the exact scope and the provider policy is suitable.

## Local storage

Oracle sessions normally persist under `~/.oracle/sessions`. They can contain the assembled prompt and file contents, response, metadata, logs, transcripts, and downloaded browser artifacts. Successful browser one-shots may be archived in ChatGPT; archive is not deletion.

To find and bind the correct parent, the local follow-up server reads session metadata, model-run metadata, the effective response-ID source (including Oracle's log fallback), effective Oracle config files, and hashes of explicitly selected workspace files. It does not return raw response IDs, API-key values, or browser cookies. Automatic selection is restricted to a completed session leaf associated with the exact workspace; it never selects the newest global session.

Immediately before a live call, approved attachments are copied into a randomly named private OS-temporary directory, checked again against the approved size and SHA-256, and made read-only. Oracle receives those copies rather than the mutable workspace paths. The wrapper removes the directory after success, failure, timeout, or cancellation. A host crash or power loss can leave a copy in the OS temporary directory; the result reports a cleanup warning when normal cleanup fails.

The follow-up wrapper passes `--retain-hours 0` on both preview and execute so neither phase automatically prunes older Oracle sessions. Inspect retention before sensitive use. Preview old sessions before any explicit scoped cleanup, and never delete the Oracle home broadly without an explicit user request.

## Package execution

The plugin launches `npx -y @steipete/oracle@0.16.1 oracle-mcp`. First use can contact npm and execute downloaded code. The top-level version is pinned, but transitive dependencies are not integrity-locked by this plugin.
