# Pre-publish Privacy Scan — pi-agent-director@1.1.0

## Scope

Worktree: `F:/pi-agent-director`. Published tree determined by `package.json` `files` field:
`["index.ts", "src/", "agents/", "README.md"]`.

Gitignored (not published): `.dev/`, `.pi/`, `AGENTS.md`, `CHANGELOG.md`,
`node_modules/`, `package-lock.json`, `dist/`, `build/`, `*.tsbuildinfo`, `.git/`.

## Identity patterns used

- `git config user.name` = `pi-agent-director` (neutral project identity, not personal)
- `git config user.email` = `noreply@pi-agent-director.local` (neutral, not personal)
- Remote origin: `https://github.com/VadimAib/pi-agent-director.git` (GitHub username `VadimAib`)
- Workstation user: `Bia` (from `C:\Users\Bia\...` paths observed in environment)
- No personal email, secret, or credential found in tracked tree.

## Findings summary

| # | File | Line | Category | Detail | Published? |
|---|------|------|----------|--------|------------|
| 1 | `README.md` | 249 | Personal identifier | GitHub username `VadimAib` in install URL | YES |
| 2 | `src/output-file.ts` | 16-17 | Personal path (placeholder) | `C:\Users\foo\project` in JSDoc example | YES |
| 3 | `src/output-file.ts` | 16 | Personal path (placeholder) | `/home/user/project` in JSDoc example | YES |
| 4 | `tests/output-file.test.ts` | 36, 57 | Personal path (placeholder) | `/home/user/project`, `/home/user/my-project` | NO (tests/ not in files) |
| 5 | `README.md` | 24, 240 | Gitignored path reference | `dist/` mentioned in docs | YES |
| 6 | `CHANGELOG.md` | 16 | Gitignored path reference | `dist/` mentioned in docs | NO |
| 7 | `AGENTS.md` | 57 | Gitignored path reference | Lists all gitignored paths | NO |
| 8 | `.git/config` | — | Neutral identity | `pi-agent-director / noreply@...` | NO (.git not published) |
| 9 | `.dev/STATE.md` | 242 | Git history | Commit authors rewritten to neutral identity | NO (.dev not published) |

## Secrets / credentials

None found. No `sk-`, `AKIA`, `gh[pousr]_`, `BEGIN ... PRIVATE KEY`, `?token=`,
`password=`, or private IP ranges in any tracked file.

## Binaries / media

None found. No images, PDFs, or binary files in the tree.

## Verdict

**One actionable finding:** `README.md:249` exposes the GitHub username `VadimAib`
in the published `README.md`. All other personal-path hits are placeholder examples
(`foo`, `user`) in code comments or test fixtures, not real personal data. No secrets,
no binaries, no real personal emails, no real personal paths in the published tree.
