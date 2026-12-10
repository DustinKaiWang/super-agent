# Security Policy

## Reporting a vulnerability

**Do not open a public GitHub issue for security vulnerabilities**, and never paste API keys, tokens, or exploit details into public issues, PRs, or discussions.

Please report vulnerabilities privately via **GitHub Security Advisories** ("Report a vulnerability" button on the repository's Security tab). Include:

- A description of the issue and its impact.
- Steps to reproduce or a minimal proof of concept.
- Affected versions / components (server, web console, desktop, node daemon, harness adapter).

We will acknowledge reports, work on a fix, and coordinate a disclosure timeline with the reporter.

## Data and credential isolation

Super Agent keeps runtime state strictly on the local machine:

- **SQLite** session/telemetry databases are written to the local user data directory — never committed to the repository.
- **Engine credentials** (API keys, OAuth tokens for Claude Code / Codex / Antigravity / DeepSeek) never enter this Git repository. They stay strictly on the user's machine: in SDK mode they are stored in the SQLite database in your local user data directory; in CLI mode Super Agent reuses the CLI's own local credential store. Credentials are only ever sent to the model endpoint you configured.
- **`.env` files and `*.db*` files are git-ignored**; only `.env.example` templates are tracked.

If you believe credentials may have been committed by mistake, rotate them immediately and contact the maintainers privately.
