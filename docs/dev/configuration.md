# Configuration reference

Every setting Toight reads, taken from the code that reads it. dsc-ircd's own settings are in its [configuration.md](https://github.com/decisionsciencecorp/ircd/blob/org-chat/docs/configuration.md); the ones Toight depends on are listed in [ircd-contract.md](ircd-contract.md#daemon-settings-toight-needs).

## Contents

- [Sidecar command line](#sidecar-command-line)
- [Sidecar config file](#sidecar-config-file)
  - [Top-level keys](#top-level-keys)
  - [`[link_previews]`](#link_previews)
  - [`[[groups]]`](#groups)
  - [`[[integrations]]`](#integrations)
  - [`[push]`](#push)
  - [Accounts file](#accounts-file)
  - [Validation and TOML layout](#validation-and-toml-layout)
- [Web client `/config.json`](#web-client-configjson)
- [Gateway flags](#gateway-flags)
- [Android runtime config](#android-runtime-config)
- [Android build properties](#android-build-properties)
- [Test and tool environment variables](#test-and-tool-environment-variables)

## Sidecar command line

```text
toight-sidecar [--config FILE]
```

| Argument | Meaning |
|----------|---------|
| `-c FILE`, `--config FILE` | Config file. Default `./config.toml`. |
| `-h`, `--help` | Print usage and exit. |

There are no environment variables. Logs go to stderr at INFO level. `SIGINT` or `SIGTERM` stops the process cleanly.

## Sidecar config file

TOML. Source: `sidecar/src/config.rs`. An annotated example: [sidecar/config.example.toml](../../sidecar/config.example.toml).

### Top-level keys

| Key | Type | Default | Meaning |
|-----|------|---------|---------|
| `event_log` | path | **required** | dsc-ircd's event log (`[event_log] path`). Opened read-only. May not exist yet at startup. |
| `db` | path | **required** | SQLite database. Created `0600`; its parent directory is set to `0700`. Give it a directory of its own. |
| `accounts_file` | path | **required** | TOML file with `[[accounts]]` entries. May be the dsc-ircd config. See [Accounts file](#accounts-file). |
| `bind` | `host:port` | `127.0.0.1:7680` | HTTP listen address. Plain HTTP; keep it on loopback. |
| `poll_ms` | integer | `250` | How often to check the event log, in milliseconds. Values below 10 are raised to 10. Also sets the push worker interval (clamped to 50–1000 ms). |
| `session_ttl_secs` | integer | `3600` | Bearer token lifetime. Must be greater than 0. Active sessions slide (renewed when less than half is left). |
| `remember_ttl_secs` | integer | `2592000` (30 days) | Lifetime for "Stay signed in" logins. Must be greater than 0. If shorter than `session_ttl_secs`, `session_ttl_secs` is used. |
| `persist_sessions` | boolean | `false` | Store token hashes in the database so a restart does not sign anyone out. When `false`, stored sessions are deleted at startup. |
| `session_secret_file` | path | unset | Same file as dsc-ircd's `[org] session_secret_file`. Turns on IRC session tickets. Must exist, be a regular file without group or other permission bits, and hold at least 32 bytes. An empty string is an error. |
| `irc_ticket_ttl_secs` | integer | `300` | Lifetime of a minted IRC ticket. 1 to 3600. |
| `cors_origin` | string | unset | One exact browser origin allowed to call the API from another origin. Unset: no CORS headers. Empty or `*` is an error. |
| `files_dir` | path | `files` beside `db` | Upload directory. Forced to `0700`. |
| `emoji_dir` | path | `emoji` beside `db` | Custom emoji directory. Forced to `0700`. |
| `avatars_dir` | path | `avatars` beside `db` | Avatar directory. Forced to `0700`. |
| `max_upload_bytes` | integer | `20971520` (20 MiB) | Largest accepted upload. Must be greater than 0. |
| `irc_upstream` | URL | unset | Turns on scheduled send. `ircs://host:port` or `wss://host:port/path`. Requires `session_secret_file`. Unset: `/v1/scheduled` answers `404`. |
| `irc_ca_file` | path | unset | Extra PEM certificates to trust for `irc_upstream`, on top of the public web roots (for a self-signed daemon certificate). Empty string is an error. |
| `irc_tls_name` | string | unset | Name to check on the upstream certificate when it differs from the `irc_upstream` host (for example `localhost`). Empty string is an error. |
| `irc_upstream_insecure` | boolean | `false` | Testing only: allow plaintext `irc://` and `ws://` upstreams on a loopback address. |
| `group_admins` | list of strings | `[]` | Accounts that may create, change, and delete user groups over the API. Empty entries are an error. |
| `broadcast_confirm_threshold` | integer | `20` | The web client asks before sending `@channel` or `@everyone` to a channel with at least this many members. `0` turns the prompt off. |

### `[link_previews]`

Unknown keys in this table are an error.

| Key | Type | Default | Meaning |
|-----|------|---------|---------|
| `enabled` | boolean | `true` | Fetch previews for links in new messages. When `false`, nothing is fetched, the job queue is cleared at startup, and `GET /v1/preferences/link-previews` reports `available: false`. |
| `allow_private` | boolean | `false` | Testing only: also fetch loopback and private addresses on any port. Logs a warning at startup. Never use in production. |

### `[[groups]]`

User groups for `@handle` mentions, repeatable. Synced into the database at startup and read-only over the API. Unknown keys are an error.

| Key | Type | Default | Meaning |
|-----|------|---------|---------|
| `handle` | string | **required** | `[A-Za-z0-9_-]{1,32}`. Not `channel`, `everyone`, or `here`, and not a configured account name. Stored lowercased. Must be unique. |
| `members` | list of strings | `[]` | Member account names. |
| `description` | string | `""` | Shown in autocomplete. Up to 200 characters. |

A group mention notifies each member who can see the conversation. Group membership grants no access.

### `[[integrations]]`

Incoming webhooks, repeatable. Each entry lets an outside tool post text as one bot account through `POST /v1/hooks/{name}` ([API.md § Incoming webhooks](../../sidecar/docs/API.md#incoming-webhooks)). Unknown keys are an error. Changes need a sidecar restart.

| Key | Type | Default | Meaning |
|-----|------|---------|---------|
| `name` | string | **required** | URL segment: `/api/v1/hooks/<name>`. 1 to 30 ASCII letters, digits, `_`, `-`. Compared case-insensitively; unique. |
| `account` | string | **required** | The bot account. Must be in `accounts_file`, same alphabet and length as `name` (so it can carry a session ticket). Unique across integrations. |
| `display_name` | string | `""` | Shown instead of the account name. Trimmed, at most 64 characters, no control or bidi control characters. |
| `token_sha256` | string | **required** | Lowercase or uppercase hex SHA-256 of the token: exactly 64 hex characters. Unique across integrations. The hash of an empty token is refused. The token itself is never in the config. |
| `destinations` | list of strings | **required** | 1 to 20 entries, each `#channel` or `@account`. No duplicates (case-insensitive). An `@account` must be in `accounts_file` and must not be the bot itself. |
| `default_destination` | string | unset | Used when a request has no `to`. Must be one of `destinations`. Unset: requests without `to` get `400`. |
| `allow_broadcast` | boolean | `false` | Allow `@channel`, `@here`, and `@everyone` in the text. |
| `enabled` | boolean | `true` | `false` refuses every request with the same `401` as a wrong token. |

Startup checks. Each stops the sidecar with an error that names the integration and the key, never a hash:

- Any `[[integrations]]` needs both `session_secret_file` and `irc_upstream`. Delivery uses session tickets only.
- At most 50 integrations.
- `name` and `account` follow the account-name rule above. No two integrations share a `name`, an `account`, or a `token_sha256`.
- `account` is not listed in `group_admins` (it never signs in).
- `account` and every `@account` destination exist in `accounts_file`.
- `default_destination`, when set, is one of `destinations`.

Rules for the bot account:

- One bot account per integration. Never use a person's account.
- Never share it with an IRC bot program or anything else that signs in. dsc-ircd keeps one connection per account, so each delivery would disconnect the other user. The sidecar cannot detect this.
- It cannot sign in to the web client or the API: `POST /v1/session` refuses it like a wrong password.
- Its `[[accounts]] password` is never read. Set a random value nobody is given.

### `[push]`

Web Push. Without this table push is off and the `/v1/push` routes answer `404`.

| Key | Type | Default | Meaning |
|-----|------|---------|---------|
| `vapid_key_file` | path | **required** | VAPID private key (PEM, PKCS#8, P-256). Created `0600` on first start if missing. An existing file readable by group or others is refused. Replacing it invalidates every subscription. |
| `subject` | string | **required** | Contact for push service operators: a `mailto:` or `https://` URL. |
| `push_preview` | boolean | `false` | Include the first 200 characters of the message text (plus `…` when cut) in the encrypted payload. Off: only sender, conversation, and ids. |
| `allow_insecure_endpoints` | boolean | `false` | Testing only: accept `http://` and loopback or private push endpoints, and ignore proxy environment variables. |

### Accounts file

`accounts_file` is read once at startup. Only `[[accounts]]` entries with a non-empty `name` and `password` are used; every other key is ignored, so the dsc-ircd config works as is.

```toml
[[accounts]]
name = "alice"
password = "replace-me"
```

The sidecar warns at startup when the file is readable by group or others, and when it has no accounts.

### Validation and TOML layout

- The sidecar refuses to start on a parse error or a failed check above, and prints the reason.
- Unknown **top-level** keys are ignored without a warning. Check spelling: a misspelled key silently keeps its default.
- In TOML, every key after a `[table]` header belongs to that table. Put plain keys first, then `[link_previews]`, `[[groups]]`, `[[integrations]]`, and `[push]`, as in the example file.
- `irc_upstream` is checked at startup: scheme, host, and (unless `irc_upstream_insecure`) TLS.

## Web client `/config.json`

The page fetches `/config.json` from its own origin at startup (`no-store`). Source: `normalizeConfig()` in `web/public/js/core/config.js`. Unknown keys are ignored.

| Key | Type | Default | Meaning |
|-----|------|---------|---------|
| `workspace` | string | `"Toight"` | Name shown in the client and the tab title. Trimmed, up to 80 characters. |
| `ircUrl` | string | `"/irc"` | dsc-ircd WebSocket URL. Relative paths resolve against the page; `http(s)` maps to `ws(s)`. On an `https` page a same-host relative URL is always `wss:`. |
| `apiUrl` | string | `"/api"` | Sidecar base URL: a same-origin path or an absolute `https://` URL. The client appends `/v1/...`. No trailing path beyond the base. |
| `defaultChannels` | list of strings | `["#general"]` | Channels joined on sign-in. Normalized and de-duplicated. |
| `allowInsecure` | boolean | `false` | Only `true` lets the client send credentials over `ws:`. Lab use only. |
| `apiEnabled` | boolean | `false` | Only `true` turns on sidecar features. |
| `sendLimit` | integer | `24` | IRC lines the client sends per 10 seconds. 5 to 1000; other values use the default. Keep it below dsc-ircd's `flood_lines_per_window` (default 30). |

If `/config.json` is missing or invalid, the client uses these defaults, which means sidecar features are off. A static host must ship this file itself. Examples: [examples/config.monolith.json](../../examples/config.monolith.json) and [examples/config.split.json](../../examples/config.split.json).

The gateway generates `/config.json` from its flags (below).

## Gateway flags

```text
python3 web/gateway/gateway.py --irc-upstream URL [options]
```

| Flag | Default | Meaning |
|------|---------|---------|
| `--listen HOST:PORT` | `127.0.0.1:8080` | Bind address. Port `0` picks a free port, printed on stdout. |
| `--public DIR` | `web/public` (next to the script) | Static files directory. |
| `--tls-cert FILE`, `--tls-key FILE` | unset | Serve HTTPS directly. |
| `--insecure-public-http` | off | Allow plain HTTP on a non-loopback address. |
| `--irc-upstream URL` | **required** | dsc-ircd WebSocket URL, for example `wss://127.0.0.1:7668/`. |
| `--irc-ca FILE` | system CAs | PEM to verify dsc-ircd's certificate. With this flag only the given file is trusted (a self-signed lab certificate works). |
| `--irc-tls-name NAME` | URL host | Name to verify on dsc-ircd's certificate. |
| `--allow-plain-upstream` | off | Permit a `ws://` IRC upstream. Lab only. |
| `--api-upstream URL` | unset | Sidecar base URL. `/api/x?y` is proxied to `<base>/x?y`. |
| `--api-ca FILE` | system CAs | PEM for an `https://` sidecar. |
| `--max-body BYTES` | `26214400` (25 MiB) | Largest API request body. Keep it at least `max_upload_bytes`. |
| `--client-config FILE` | unset | JSON object merged into `/config.json`. |
| `--workspace NAME` | `Toight` | Sets `workspace` in `/config.json`. |
| `--default-channel CHAN` | `#general` | Sets `defaultChannels`. Repeatable. |
| `--allow-insecure-client` | off | Sets `allowInsecure: true`. Lab only. |
| `--allowed-origin ORIGIN` | unset | Only these `Origin` values may open `/irc`. Repeatable. |
| `--quiet` | off | No request logging. |

The gateway's `/config.json` starts from `{"workspace": "Toight", "ircUrl": "/irc", "apiUrl": "/api", "defaultChannels": ["#general"], "allowInsecure": false}`, merges `--client-config`, then applies `--workspace`, `--default-channel`, and `--allow-insecure-client`. If the result has no boolean `apiEnabled`, it is set to whether `--api-upstream` is given.

## Android runtime config

A Java properties file (UTF-8, at most 16 KiB) on the device. Source: `ChatConfig.kt`. Template: [android/toight.properties.example](../../android/toight.properties.example).

| Key | Required | Meaning |
|-----|----------|---------|
| `origin` | yes | `https://host[:port]` that serves `web/public/` and `/config.json`. No path, query, or user name. |
| `unifiedpush_distributor` | no | Package name of the UnifiedPush distributor for Private delivery when the user has not picked one, for example `io.heckel.ntfy`. |

Unknown keys are ignored. Locations, first match wins:

1. `/sdcard/Android/data/<applicationId>/files/toight.properties`
2. A copy in the app's private storage, made when the user picks a file on the setup screen

## Android build properties

Set with `-P<name>=<value>` or in `android/gradle.properties`.

| Property | Default | Meaning |
|----------|---------|---------|
| `toight.fcm` | `true` | Bundle the embedded FCM distributor (Standard delivery through Google push). `false` builds without Google code; only Private (UnifiedPush) delivery remains. |
| `toight.applicationId` | `com.decisionsciencecorp.toight` | Package name. The device config path follows it. |

## Test and tool environment variables

| Variable | Used by | Meaning |
|----------|---------|---------|
| `IRCD_BIN` | `sidecar/tools/ircd_e2e.sh`, `web/tools/e2e/*.py` | Path to a dsc-ircd binary (`target/debug/ircd` or `target/release/ircd`). |
| `SIDECAR_BIN` | `sidecar/tools/ircd_e2e.sh` | Sidecar binary. Default `sidecar/target/debug/toight-sidecar`. |
| `TOIGHT_SIDECAR_BIN` | `web/tools/e2e/*.py` that need the sidecar | Sidecar binary. |
| `KEEP_TMP` | Both | `1` keeps the temporary directory with configs, logs, and databases. |
| `CHAT_E2E_USER_A`, `CHAT_E2E_PASS_A`, `CHAT_E2E_USER_B`, `CHAT_E2E_PASS_B` (and `_C` for features) | `web/tools/e2e/shell_e2e.py`, `features_e2e.py` with `--url` | Accounts on a deployed instance. Never commit them. |
| `COVERAGE_MIN` | `web/tools/coverage.mjs` | Line coverage threshold. Default 90. |
