- Category: source file scan
- URL: file://F:/pi-agent-director/README.md
- Language: markdown

## Key takeaways

- README.md is in the npm `files` allowlist → it WILL be published.
- Line 249: GitHub install URL `https://github.com/VadimAib/pi-agent-director` contains the personal GitHub username `VadimAib`.
- Lines 24 and 240: references `dist/` (a gitignored build output directory) — dead pointer for anyone cloning from npm since `dist/` is not in `files` and not published.
- No emails, secrets, credentials, or real personal paths found in README.md.

## Relevance

Primary privacy finding: the GitHub username `VadimAib` would be exposed to anyone installing the package from npm. This is the only published personal identifier in the tree.
