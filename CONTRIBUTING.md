# Contributing to Dreamwalk MCP

## Prerequisites

- Node.js 24 (see [`.nvmrc`](.nvmrc)) and pnpm 9.15.1 (via Corepack)
- Git. On Windows, building from source requires Git Bash or WSL because the build scripts invoke `bash`

## Build from source

```sh
git clone https://github.com/dzungphieuluuky/dreamwalk-mcp.git
cd dreamwalk-mcp
corepack enable
pnpm install --frozen-lockfile
pnpm build:chrome
```

Load `dist/` as an unpacked extension (see [Quick start](README.md#quick-start)). After rebuilding, reload the extension and refresh open chat tabs.

## Tests

Run the smallest set that covers your change, then the affected suite:

```sh
pnpm exec vitest run tests/unit/<your-test>.test.ts
pnpm typecheck
pnpm test:brave
```

`pnpm test:brave` rebuilds the extension and runs Playwright scenarios in temporary Brave profiles with simulated chat pages and a real local proxy. It needs no AI account. Set `BRAVE_PATH` if Brave is outside `/usr/bin/brave-browser`.

## Working rules

- Keep changes focused. One concern per pull request.
- Add a regression test for every bug fix.
- Verify visible UI changes in Brave with isolated fixtures; keep personal profiles, accounts, and files untouched.
- Do not add dependencies for a few lines of code.
- Keep README and `CHANGELOG.md` claims in sync with behavior.

## Reporting bugs

Open an issue with the affected chat site, transport (SSE, Streamable HTTP, WebSocket), and steps to reproduce. Redact secrets, tokens, and private paths from logs before pasting. For vulnerabilities, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.
