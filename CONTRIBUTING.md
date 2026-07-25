# Contributing

Contributions are welcome, especially focused improvements to safety,
cross-platform behavior, tests, and documentation.

Before opening a pull request:

1. Keep live external calls behind explicit user approval.
2. Do not weaken workspace containment, secret-path checks, immutable previews,
   session binding, or the no-blind-retry rule.
3. Add regression coverage for behavior changes.
4. Run `npm test`.
5. Do not commit Oracle sessions, browser data, credentials, or proprietary
   fixtures.

For security-sensitive findings, follow [SECURITY.md](SECURITY.md) instead of
opening a public issue.
