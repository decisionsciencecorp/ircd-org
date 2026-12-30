# Developer and operator documentation

For people who build, change, deploy, or run Toight. Users of the chat should read the [user guide](../user/README.md) instead.

## Start here

| If you want to... | Read |
|-------------------|------|
| Understand how the parts fit | [architecture.md](architecture.md) |
| Run Toight on your machine | [development.md](development.md) |
| Install it on a server | [../INSTALL.md](../INSTALL.md), after [../REQUIREMENTS.md](../REQUIREMENTS.md) |
| Run it in production | [operations.md](operations.md) |
| Look up a setting | [configuration.md](configuration.md) |
| Fix a problem | [troubleshooting.md](troubleshooting.md) |
| Build a feature | [adding-a-feature.md](adding-a-feature.md) |

## All pages

| Page | Contents |
|------|----------|
| [architecture.md](architecture.md) | Components, diagram, data flow, design rules, repository layout |
| [development.md](development.md) | Tools, a local stack, tests |
| [auth.md](auth.md) | Accounts, password and ticket modes, bearer sessions, browser storage, revocation |
| [ircd-contract.md](ircd-contract.md) | What Toight needs from dsc-ircd: org mode, event log, capabilities, tags, tickets |
| [sidecar.md](sidecar.md) | Sidecar process, modules, storage, migrations, ingest, workers, change feed, authorization, limits |
| [web-client.md](web-client.md) | Web client modules, state, controller, API client, UI conventions, service worker |
| [gateway.md](gateway.md) | The optional Python gateway |
| [android.md](android.md) | Android app internals |
| [configuration.md](configuration.md) | Every setting: sidecar, `/config.json`, gateway, Android |
| [operations.md](operations.md) | systemd, TLS and proxies, accounts, backup and restore, upgrades, event log, monitoring |
| [calls.md](calls.md) | 1:1 audio calls: how they work, coturn and TURN setup, operating them |
| [calls-design.md](calls-design.md) | Design note for calls and later slices |
| [security.md](security.md) | Security model and operator checklist |
| [troubleshooting.md](troubleshooting.md) | Symptoms and fixes |
| [limitations.md](limitations.md) | Known limitations |
| [adding-a-feature.md](adding-a-feature.md) | End-to-end checklist for a new feature |

## Component references

- [sidecar/README.md](../../sidecar/README.md) and [sidecar/docs/API.md](../../sidecar/docs/API.md): the sidecar and its HTTP API
- [sidecar/docs/TESTING.md](../../sidecar/docs/TESTING.md): sidecar tests
- [web/README.md](../../web/README.md), [web/docs/DEPLOY.md](../../web/docs/DEPLOY.md), [web/docs/TESTING.md](../../web/docs/TESTING.md): web client, gateway deployment, tests
- [android/README.md](../../android/README.md): Android app
