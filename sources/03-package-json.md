- Category: source file scan
- URL: file://F:/pi-agent-director/package.json
- Language: json

## Key takeaways

- `files` allowlist: `["index.ts", "src/", "agents/", "README.md"]` — determines what is published.
- `agents/` does not exist at root level (actual agents live in `.pi/agents/`) → dead reference in the allowlist.
- `.pi/`, `AGENTS.md`, `CHANGELOG.md`, `.dev/`, `package-lock.json`, `node_modules/`, `dist/`, `build/`, `*.tsbuildinfo` are NOT in `files` → NOT published.
- No personal data, emails, secrets, or credentials in package.json itself.
- Peer dependencies: `@earendil-works/pi-coding-agent`, `pi-confinement-core`, `typebox` — all optional, no personal data.

## Relevance

Defines the published package boundary. Critical for understanding what leaks. The `agents/` entry is a dead reference; no actual agents directory at root would be published.
