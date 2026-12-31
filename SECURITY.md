# Security policy

## Report a vulnerability

Do not open a public issue with exploit details. Use GitHub private vulnerability reporting on this repository if it is available. Otherwise contact the maintainer privately through the GitHub profile (<https://github.com/dzungphieuluuky>).

Include: affected component (extension, built-in proxy, or native host), steps to reproduce, impact, and any proof-of-concept you are willing to share.

## Supported versions

Only the latest GitHub release receives security fixes. Older releases have no support window.

## Scope notes

Dreamwalk runs local MCP tools with your user permissions by design. A report that a tool ran after the user clicked **Run** is expected behavior, not a vulnerability. Reports that execution happens without approval, that a completed call replays, that the proxy listens beyond loopback without a token, or that secrets reach logs are in scope.

See the [Security model](README.md#privacy-security-and-permissions) section in the README.
