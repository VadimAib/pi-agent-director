- Category: source file scan
- URL: file://F:/pi-agent-director/src/output-file.ts
- Language: typescript

## Key takeaways

- `src/` IS in the npm `files` allowlist → this file WILL be published.
- Lines 16-17: JSDoc comment contains example paths:
  - POSIX: `/home/user/project` → placeholder `user`, not a real path
  - Windows: `C:\Users\foo\project` → placeholder `foo`, not a real path
- These are documentation examples with generic placeholder names, not real personal paths.
- No secrets, credentials, or real personal data found.

## Relevance

Published file. Contains placeholder personal-path examples (`user`, `foo`) in comments only — not real personal data, but they follow the pattern of personal paths and could be mistaken for real paths by a casual reader.
