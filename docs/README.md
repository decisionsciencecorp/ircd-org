# Toight documentation

## For users

| Document | Contents |
|----------|----------|
| [user/README.md](user/README.md) | The user guide: signing in, conversations, messages, notifications, and every feature of the web and Android clients |

## Installing

| Document | Contents |
|----------|----------|
| [../AGENTS.md](../AGENTS.md) | Instructions for an AI agent that installs and configures everything for one user |
| [REQUIREMENTS.md](REQUIREMENTS.md) | What must be in place before you install: dsc-ircd settings, toolchains, TLS |
| [INSTALL.md](INSTALL.md) | Monolith install (one host) and split install (web client on another host); optional session tickets, scheduled send, push, and the Android app |
| [../web/docs/DEPLOY.md](../web/docs/DEPLOY.md) | The gateway behind nginx on one host |

## Developing and operating

| Document | Contents |
|----------|----------|
| [dev/README.md](dev/README.md) | Index of the developer and operator docs |
| [dev/architecture.md](dev/architecture.md) | Components, data flow, repository layout |
| [dev/development.md](dev/development.md) | Local stack and tests |
| [dev/auth.md](dev/auth.md) | Authentication and sessions |
| [dev/ircd-contract.md](dev/ircd-contract.md) | What Toight needs from dsc-ircd |
| [dev/sidecar.md](dev/sidecar.md) | Sidecar internals |
| [dev/web-client.md](dev/web-client.md) | Web client internals |
| [dev/gateway.md](dev/gateway.md) | Gateway internals |
| [dev/android.md](dev/android.md) | Android internals |
| [dev/configuration.md](dev/configuration.md) | Configuration reference |
| [dev/operations.md](dev/operations.md) | Operations: services, TLS, accounts, backup, upgrades, monitoring |
| [dev/security.md](dev/security.md) | Security model |
| [dev/troubleshooting.md](dev/troubleshooting.md) | Troubleshooting |
| [dev/limitations.md](dev/limitations.md) | Known limitations |
| [dev/adding-a-feature.md](dev/adding-a-feature.md) | Adding a feature end to end |

## Component references

| Document | Contents |
|----------|----------|
| [../sidecar/README.md](../sidecar/README.md) | The Toight sidecar: what it stores and how to run it |
| [../sidecar/docs/API.md](../sidecar/docs/API.md) | Sidecar HTTP API |
| [../sidecar/docs/TESTING.md](../sidecar/docs/TESTING.md) | Sidecar tests |
| [../web/README.md](../web/README.md) | The Toight web client and gateway |
| [../web/docs/TESTING.md](../web/docs/TESTING.md) | Web client and gateway tests |
| [../android/README.md](../android/README.md) | The Toight Android app |

## Project

| Document | Contents |
|----------|----------|
| [../README.md](../README.md) | Overview |
| [../CONTRIBUTING.md](../CONTRIBUTING.md) | Contributing |
| [../SECURITY.md](../SECURITY.md) | Reporting a vulnerability |

## dsc-ircd

The IRC server has its own documentation on the `org-chat` branch of its repository, including [SIDECARS.md](https://github.com/decisionsciencecorp/ircd/blob/org-chat/docs/SIDECARS.md) (preparing the daemon for the sidecar), [EVENT-LOG.md](https://github.com/decisionsciencecorp/ircd/blob/org-chat/docs/EVENT-LOG.md), [protocol.md](https://github.com/decisionsciencecorp/ircd/blob/org-chat/docs/protocol.md), and [configuration.md](https://github.com/decisionsciencecorp/ircd/blob/org-chat/docs/configuration.md).
