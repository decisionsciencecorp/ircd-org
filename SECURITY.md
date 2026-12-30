# Security policy

## Reporting a vulnerability

Please do not report security problems in public issues, pull requests, or discussions.

Report them privately to the maintainers. If the repository has GitHub private vulnerability reporting turned on, use it (the **Security** tab, **Report a vulnerability**). Otherwise, contact the maintainers through a private channel and ask for a secure way to send the details before you send them.

Include:

- The affected part (sidecar, web client, gateway, Android app) and the commit or version.
- What an attacker can do, and what access they need (none, a signed-in account, a channel member, the server host).
- Steps to reproduce, or a proof of concept.
- Any configuration that matters (for example: split layout, `cors_origin`, session tickets, `[push]`, link previews).

Do not include real user data, passwords, tokens, or keys. Do not test against servers you do not run or have permission to test.

## Scope

In scope: code in this repository, namely the Toight sidecar, the web client, the gateway, and the Android app, and the example configurations and documentation where they would lead an operator into an insecure setup.

The IRC server, dsc-ircd, lives in its [own repository](https://github.com/decisionsciencecorp/ircd); report issues in it there. If you are unsure which side a problem is on, report it here and say so.

Toight's security model, including what it does not protect against, is described in [docs/dev/security.md](docs/dev/security.md).

## Supported versions

There are no tagged releases or release branches yet. Fixes are made on the `main` branch; run a current `main`.

## For operators

- Follow the checklist in [docs/dev/security.md](docs/dev/security.md#operator-checklist).
- Keep dsc-ircd, the sidecar, the web client files, and the Android app up to date together; see [docs/dev/operations.md](docs/dev/operations.md#upgrades).
