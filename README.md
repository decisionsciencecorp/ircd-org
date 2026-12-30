# Toight

Toight is self-hosted team chat. It runs on top of [dsc-ircd](https://github.com/decisionsciencecorp/ircd), an IRC server, and adds what a team expects from chat today: message history, direct and group messages, threads, reactions, search, files, notifications, and a web and Android client.

IRC carries the live messages. A companion service, the Toight sidecar, reads dsc-ircd's event log and stores and serves everything IRC does not keep. Everything runs on your own servers.

## Let an AI agent set it up

Give [AGENTS.md](AGENTS.md) to your coding agent. It asks about your team, your server, and the features you want, then installs, configures, and checks the result.

## Features

| Area | What you get |
|------|--------------|
| Conversations | Public and private channels, direct messages (also to people who are offline), group DMs of up to nine people |
| Messages | Threads (optionally also posted to the channel), reactions, edits and deletes, formatting, long multi-paragraph messages, forwarding, message links, link previews |
| Staying on top | Unread markers and counts, an Unreads view with Catch Up, a Threads view, Activity (mentions, replies, reactions, keywords), saved messages, reminders |
| Mentions | `@person`, user groups (`@oncall`), `@channel`, `@everyone`, `@here`, keyword alerts |
| Writing | Drafts kept across devices, scheduled send, slash commands, emoji and custom emoji, typing indicators |
| Finding things | Full-text search with `in:`, `from:`, date, and `has:` filters; Files and Pins tabs; conversation bookmarks |
| People | Profiles with display name, title, time zone, avatar, and custom status |
| Notifications | Web Push and Android push, per-conversation levels, mute, do-not-disturb, quiet hours |
| Organizing | Custom sidebar sections, quick switcher, keyboard shortcuts |
| Moderation | Channel operators, kick and ban, channel descriptions, read-only archived channels, channel rename that keeps history |
| Clients | A web client that installs as an app (PWA) on desktop and mobile, and an Android app |

The [user guide](docs/user/README.md) explains each feature.

## Components

| Component | Path | What it is |
|-----------|------|------------|
| Toight sidecar (`toight-sidecar`) | [`sidecar/`](sidecar/README.md) | A Rust service beside dsc-ircd. Reads the event log and serves history, threads, search, files, notifications, and the rest over an authenticated JSON API. |
| Toight web client | [`web/`](web/README.md) | Static HTML, CSS, and plain JavaScript modules. No build step. Includes an optional Python gateway that serves the client and proxies to dsc-ircd and the sidecar on one origin. |
| Toight Android app | [`android/`](android/README.md) | The web client in a native shell, with background notifications. |
| dsc-ircd | [separate repository](https://github.com/decisionsciencecorp/ircd) (`org-chat` branch) | The IRC server. Not part of this repository. |

How they fit together: [docs/dev/architecture.md](docs/dev/architecture.md).

## Quick start

This outline assumes Linux, a Rust toolchain, Python 3, and a host name with a TLS certificate. The full guide is [docs/INSTALL.md](docs/INSTALL.md); check [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md) first.

1. Build dsc-ircd from its `org-chat` branch. In its config, turn on `[event_log]` and `[org]`, add a WSS listener, set `[websocket] allowed_origins` to your page origin (for example `https://chat.example.com`), and add `[[accounts]]`.
2. Build and configure the sidecar:

   ```bash
   cd sidecar
   cargo build --release
   sudo mkdir -p /etc/toight
   sudo cp config.example.toml /etc/toight/sidecar.toml   # edit event_log, db, accounts_file
   ./target/release/toight-sidecar --config /etc/toight/sidecar.toml
   ```

   Run it as the same Unix user as dsc-ircd.
3. Serve the web client and connect it to both backends, for example with the included gateway behind your TLS terminator:

   ```bash
   # from the repository root, in a second shell
   python3 web/gateway/gateway.py \
     --listen 127.0.0.1:8080 \
     --irc-upstream wss://127.0.0.1:7668/ \
     --api-upstream http://127.0.0.1:7680
   ```

4. Open `https://chat.example.com/` and sign in with an account from `[[accounts]]`.

To try everything on one machine first, follow [docs/dev/development.md](docs/dev/development.md#run-a-local-stack).

## Documentation

| Guide | For |
|-------|-----|
| [User guide](docs/user/README.md) | People who use Toight |
| [Agent setup guide](AGENTS.md) | An AI agent doing the full setup for you |
| [Requirements](docs/REQUIREMENTS.md) | What you need before installing |
| [Install](docs/INSTALL.md) | Installing on one host, or with the web client on a separate host |
| [Developer and operator docs](docs/dev/README.md) | Architecture, configuration, operations, security, troubleshooting, development |
| [Sidecar API](sidecar/docs/API.md) | Every HTTP route of the sidecar |
| [All documentation](docs/README.md) | The full index |
| [Contributing](CONTRIBUTING.md) | How to propose changes |
| [Security](SECURITY.md) | How to report a vulnerability |

## License

Program source (`sidecar/src/`, `sidecar/tests/`, `sidecar/tools/`, `sidecar/Cargo.toml`, `sidecar/Cargo.lock`, `web/public/js/`, `web/gateway/`, `web/tests/`, `web/tools/`) is licensed under the GNU Affero General Public License, version 3 only ([LICENSE-AGPL-3.0](LICENSE-AGPL-3.0)). Everything else, including this documentation, is licensed under Creative Commons Attribution-ShareAlike 4.0 ([LICENSE-CC-BY-SA-4.0](LICENSE-CC-BY-SA-4.0)). [LICENSE](LICENSE) is the authoritative statement of which license covers which files.

Copyright (c) 2026 Decision Science Corp.
