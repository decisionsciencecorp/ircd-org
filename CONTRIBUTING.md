# Contributing to Toight

Thank you for helping. This page explains how to propose a change and what a change needs before it can be merged.

## Contents

- [Before you start](#before-you-start)
- [Reporting bugs](#reporting-bugs)
- [Setting up](#setting-up)
- [Making a change](#making-a-change)
- [Code guidelines](#code-guidelines)
- [Tests](#tests)
- [Documentation](#documentation)
- [Commits and pull requests](#commits-and-pull-requests)
- [Licensing of contributions](#licensing-of-contributions)

## Before you start

- **Security issues** are not reported in public issues. See [SECURITY.md](SECURITY.md).
- **Larger changes**: open an issue describing the problem and your approach first, so the design can be agreed before you write the code.
- **dsc-ircd changes**: Toight runs on [dsc-ircd](https://github.com/decisionsciencecorp/ircd). If a feature needs new server behavior or a new event log record, propose it in that repository.

## Reporting bugs

Open an issue with:

- What you did, what you expected, and what happened.
- Which parts and versions: the commit of this repository, the dsc-ircd commit, browser or Android version.
- Relevant log lines from the sidecar, the gateway, or the browser console, with passwords, tokens, tickets, keys, host names you do not want public, and message content removed.

## Setting up

Follow [docs/dev/development.md](docs/dev/development.md) to build each part and run a local stack. Read [docs/dev/architecture.md](docs/dev/architecture.md) for how the parts fit together.

## Making a change

1. Branch from `main`.
2. Keep each change focused on one thing.
3. For a feature that spans the sidecar and the client, follow [docs/dev/adding-a-feature.md](docs/dev/adding-a-feature.md).
4. Add or update tests and documentation in the same change.
5. Run the test suites for every part you touched.

## Code guidelines

### General

- Authorize by account, never by nick, and check visibility at request time. A resource the caller may not see answers `404`.
- Never log passwords, tokens, tickets, keys, push endpoints, or message text.
- No secrets, real host names, or real accounts in code, tests, examples, or docs. Use `example.com` and made-up names.
- Prefer small, explicit code over new dependencies.

### Sidecar (Rust)

- Format with `cargo fmt`. Run `cargo clippy` and fix warnings in the code you touch.
- One module per feature: schema and `migrate`, ingest hooks, and `routes()`, with the rules stated in the module's doc comment.
- Migrations must be idempotent (`CREATE ... IF NOT EXISTS`, `store::add_column`, `store::once`).
- SQL uses bound parameters only.
- Every mutating route has a change feed rule in `changes::RULES` or is listed in `changes::UNTRACKED`.
- Limits are named constants and are enforced.

### Web client (JavaScript)

- Plain ES modules. No build step, no bundler, no npm dependencies.
- Logic goes in `web/public/js/core/` without DOM access, with side effects injected. `web/public/js/ui/` only renders and wires events.
- Build DOM nodes and set text with `textContent`. Never use `innerHTML`, inline scripts, inline styles, or `eval`.
- Check for each sidecar feature and degrade quietly when it is missing (`404`) or the sidecar is down.
- Keep `SHELL` in `web/public/sw.js` in step with the files the app loads.

### Gateway (Python)

- Python 3 standard library only.

### Android (Kotlin)

- Keep logic that can be pure JVM (parsing, decisions) in pure classes with JVM tests.
- No keys, `google-services.json`, keystores, or device config in the repository.

## Tests

| Part | Command | Gate |
|------|---------|------|
| Sidecar | `cd sidecar && cargo test` | All pass; line coverage of the library at least 90% (`cargo tarpaulin`) |
| Web client | `cd web && node tools/coverage.mjs` | All pass; line coverage of `public/js/core/` at least 90% |
| Gateway | `cd web && python3 -m unittest discover -s tests -p 'test_*.py' -v` | All pass |
| Android | `cd android && ./gradlew :app:testDebugUnitTest` and `node --test android/app/src/test/js/*.test.mjs` | All pass |

The browser end-to-end scripts need a dsc-ircd binary and Playwright; run the ones that cover the area you changed. Details: [sidecar/docs/TESTING.md](sidecar/docs/TESTING.md), [web/docs/TESTING.md](web/docs/TESTING.md).

There is no CI configuration in this repository yet, so state in your pull request which suites you ran.

## Documentation

- Update [sidecar/docs/API.md](sidecar/docs/API.md) for any route change. Route headings use the exact form `` ### `METHOD /path` ``; a sidecar unit test reads them.
- Update [docs/dev/configuration.md](docs/dev/configuration.md) and `sidecar/config.example.toml` for any new setting. Update [AGENTS.md](AGENTS.md) when setup changes, and keep the copy in dsc-ircd identical.
- Update the [user guide](docs/user/README.md) for anything users see.
- Keep the heading text of sections that code comments cite (search the code for `.md`).
- Write plain, direct English. Use `example.com` in examples.

## Commits and pull requests

- Write commit messages that say what changed and why, in the imperative ("Add channel bookmarks").
- In the pull request, describe the change, how you tested it, and anything reviewers should look at closely (authorization, migrations, security headers).
- Keep unrelated formatting changes out of the diff.

## Licensing of contributions

This repository is dual-licensed: program source under AGPL-3.0-only, everything else under CC-BY-SA-4.0. [LICENSE](LICENSE) lists which paths fall under which license. By submitting a contribution you agree that it is licensed under the license that covers the files it changes.
