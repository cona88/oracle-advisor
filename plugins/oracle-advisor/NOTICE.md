# Attribution

Oracle Advisor invokes [`@steipete/oracle`](https://github.com/steipete/oracle)
from a vendored, checksum-bound package built from upstream commit
`573b6c7d87e8d2ea9556f2a9596585975017e1de`.

Oracle is Copyright Peter Steinberger and contributors and is distributed under
the MIT License. The vendored tarball contains compiled Oracle code plus its
upstream `LICENSE`; the Oracle name is used only to identify the upstream
integration. Oracle Advisor remains an independent integration and does not
claim upstream endorsement.

The v0.2 follow-up workflow was independently implemented after reviewing these open-source projects for design patterns:

- [`yukimaru77/free-super-whisper`](https://github.com/yukimaru77/free-super-whisper), MIT: stable Oracle session slugs, session-first recovery, and a Codex-local MCP guard;
- [`parlance-labs/super-oracle`](https://github.com/parlance-labs/super-oracle), MIT: strict result validation, recursion protection, and progress heartbeats;
- [`StartupBros-com/pro-gate`](https://github.com/StartupBros-com/pro-gate), MIT: avoid blind retries after an external submission may have landed;
- [`RepoPrompt/repoprompt-ce`](https://github.com/RepoPrompt/repoprompt-ce), Apache-2.0: prefer explicit conversation IDs and otherwise scope automatic resume to the current workspace.

No source code from those projects is bundled. The plugin adopts the interoperable behavior at a design level and delegates Oracle session continuation to the official public CLI.
