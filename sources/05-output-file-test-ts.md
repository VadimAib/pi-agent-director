- Category: source file scan
- URL: file://F:/pi-agent-director/.dev/tests/output-file.test.ts
- Language: typescript

## Key takeaways

- `tests/` is NOT in the npm `files` allowlist → this file will NOT be published.
- Line 36: `encodeCwd("/home/user/project")` — test fixture with placeholder `user`.
- Line 57: `const cwd = "/home/user/my-project"` — test fixture with placeholder `user`.
- No secrets, credentials, or real personal data found.

## Relevance

Not published. Test fixtures use generic placeholder `user` — not real personal data.
