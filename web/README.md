# ircd-chat

A privately run, Slack-like web chat client for [dsc-ircd](https://github.com/decisionsciencecorp/ircd). It speaks
IRC over a secure WebSocket: no framework, no bundler, no npm dependencies.

This tree lives in [ircd-org](https://github.com/decisionsciencecorp/ircd-org) under `web/`. The pages are static files. Any HTTP server, including a multihost site, can serve `public/` if `/config.json` names the IRC WebSocket and the sidecar API. Install shapes are in the parent [INSTALL](../docs/INSTALL.md) guide.

```
browser ──https/wss──▶ gateway (Python stdlib) ──wss──▶ dsc-ircd
                          │
                          └──http(s)──▶ optional sidecar (/api/*)
```

## What works (slices 1–9)

- **Sign in**: account and password, SASL PLAIN, `CAP LS 302`, and requests only
  for the caps the server advertises (`sasl message-tags server-time account-tag
  batch away-notify draft/chathistory echo-message`). The password stays in
  memory only and is never written to storage. Without session tickets a
  reload returns to the login screen; with them (see below) it signs back in.
  Credentials are refused over
  `ws:` unless `allowInsecure` is set. After an unexpected drop the client
  reconnects with backoff.
- **Shell**: rail (Home, DMs), sidebar (channels, DMs, you), conversation pane
  (name, topic, member count, messages, composer), collapsible member list,
  browse channels (LIST), create channel (with Private = `+i`, shown with a lock),
  invite and accept, edit topic (a 482 reply is shown as a readable error), leave.
  Default channels and channels you joined before are joined on sign-in.
- **Mobile (≤ 768 px)**: a Slack-shaped shell. A bottom nav (Home, DMs,
  Activity with its badge, Later, Search) replaces the rail; Home and DMs show
  the conversation list full screen. Conversations, threads, the member list,
  and search open as full-screen sheets with a back button, and the browser
  back button (or swipe) closes the top sheet. Tapping a message opens an
  action sheet: react, reply in thread, edit / delete (your own), pin, save,
  mark unread. The shell follows `visualViewport`, so the composer stays above
  the soft keyboard. On touch screens without hover the action sheet replaces
  the hover toolbar at any width.
- **Installable (PWA)**: `manifest.webmanifest` (standalone, icons in
  `public/icons/`, drawn by `tools/make-icons.mjs`) and `sw.js`, a service
  worker that caches only the app shell, network first, so the installed app
  opens offline. It never touches `/api`, `/irc`, or `/config.json`. An offline
  banner shows at the top of the shell and the client
  reconnects as soon as the network returns. Serve `sw.js` from the site root
  (it controls `/`); service workers need HTTPS (or `localhost`).
- **Notifications (Web Push)**: when the sidecar has `[push]`, DMs and
  @mentions arrive as system notifications, also with the app closed. The
  page never asks for permission on load: after sign-in it subscribes only if
  notifications are already allowed, otherwise the user menu offers **Enable
  notifications**. A click opens the message through its permalink (focusing
  an open window, or opening `/?conv=<conversation>#/c/<conversation>/m/<msgid>`),
  and the conversation alone if that message is gone. Notifications name the sender and
  conversation; message text is included only if the operator turns on
  `push_preview`. Sign-out removes this browser's subscription.
- **Desktop notifications (in-page)**: without Web Push (no `[push]`, no
  service worker, or push failed), the same **Enable notifications** button
  asks for browser permission — the only place it is asked, never on load.
  Once allowed, a DM or a mention of you (@nick, `@channel` / `@everyone` /
  `@here`, or a group you are in) that arrives while the tab is hidden shows
  a notification with the sender, conversation, and a one-line preview.
  Muted conversations stay quiet unless muted with "notify me on mentions"
  and this is a mention; do-not-disturb, quiet hours, and `desktop_mode =
  "none"` hold back everything. With Web Push on, the service worker shows
  it instead (never two). A click focuses the tab and opens the conversation
  (and the thread, for a reply). The tab-title dot (`● Workspace`) follows
  the same mute and do-not-disturb rules. Rules: `alertFor` in
  `core/notify-prefs.js`.
- **Mute and do-not-disturb**: the conversation menu (**Mute** in the header,
  or the **⋯** menu on a phone) mutes a conversation, or mutes it but keeps
  @mentions. A muted conversation is dimmed in the sidebar with a bell-off
  glyph and shows no unread dot or count; with "notify me on mentions", an
  unread @mention of you (direct or user group) still shows its badge.
  `@channel` / `@here` never break through in the sidebar (they are not in
  the sidecar's mention count) but do push with "notify me on mentions". The
  user menu's **Pause notifications** offers 30 minutes, 1 hour, 2 hours,
  until tomorrow (09:00), and quiet hours (opens Notification settings,
  below); a crescent next to your name shows while paused. Both
  are stored on the sidecar (`/v1/mutes`, `/v1/preferences/notifications`),
  which holds back Web Push accordingly. `/mute` toggles mute for the open
  conversation; `/dnd [30m|1h|2h|tomorrow|quiet|off]` pauses (default 1h) or
  resumes notifications. Rules: `core/notify-prefs.js`.
- **Notification settings** (user menu): the default level (**Direct
  messages and mentions** or **Everything**), thread-reply notifications on
  or off, keywords (up to 20, whole words, case-insensitive; they alert like
  a mention in channels and group DMs and are highlighted in messages), and
  quiet hours with your own start and end times (22:00–08:00 prefilled;
  equal times are refused). It also lists per-conversation exceptions (levels
  and mutes) with **Reset**. The header's **Notifications** menu sets one
  conversation to **All new messages**, **Just mentions**, or **Default**,
  next to the mute choices. Group DMs default to all new messages.
  Notification wording: "Replied in a thread" for a followed thread,
  "New message" for an all-messages conversation; a click on a reply opens
  the thread.
- **Following threads**: you follow a thread you started, replied to, or were
  @mentioned in, and every thread in a 1:1 DM. **Follow thread** /
  **Unfollow thread** is in the thread pane header, the message menu, and
  the Threads view. Replies in followed threads notify you (unless thread
  replies are turned off) and show in Activity.
- **Others' paused state**: a crescent next to a person's name in the DM list
  and member list, on their profile card, and a note above the composer in a
  1:1 DM say they have paused notifications.
- **Android app only: Notification delivery** in Notification settings:
  **Standard (Google push)**, the default, or **Private (UnifiedPush)**
  through a distributor app such as ntfy. Switching re-registers this device;
  a failure is shown, never silently undone (`android/README.md`).
- **Custom sidebar sections**: **Create section** under the sidebar lists
  adds a named section; its **⋯** menu renames or deletes it (deleting puts
  its conversations back under Channels and Direct messages), and its title
  collapses or expands it. **Move to section** (right-click a channel, DM,
  or group DM row, or the header **⋯** menu, which also works on a phone)
  moves a conversation into a section, back out, or into a new section. A
  moved conversation shows only in its section; a collapsed section still
  shows its unread conversations and the open one. The DMs-only sidebar
  lists every DM. Alt+Shift+↑ / ↓ follows the order shown. Sections are per
  account and stored on the sidecar (`/v1/sidebar/sections`); each change
  shows at once and is undone with a notice if the sidecar refuses it.
  Hidden without the sidecar or with an older one. Rules: `core/sections.js`.
- **Quick switcher and shortcuts**: Cmd/Ctrl+K (also from the composer) or
  **Jump to…** at the top of the sidebar (on a phone: the Home / DMs list)
  opens a switcher over joined channels, DMs, group DMs (by name or by
  participant, never `#gdm-…`), and people from the sidecar who have no DM
  yet (picking one starts the DM). Empty: unread first, then recently
  visited; typing ranks by match (exact, prefix, word, substring, fuzzy) with
  unread and recent as tie-breakers. `#` limits it to channels, `@` to people
  and DMs. Arrows move, Enter or a click opens (from any view; on a phone the
  conversation sheet opens), Escape closes and puts focus back.
  Alt+Shift+↑ / ↓ (⌥⇧ on a Mac) jumps to the previous / next unread
  conversation in sidebar order, wrapping and skipping muted ones.
  Cmd/Ctrl+/ lists the shortcuts. None of these fire on the login screen or
  over another dialog. Without the sidecar the switcher still lists
  conversations (no people). Rules: `core/switcher.js`.
- **Messages**: Enter sends and Shift+Enter adds a newline. Each line is sent as
  its own PRIVMSG with control characters stripped, and long lines are split by
  bytes. URLs are linkified safely. Consecutive messages are grouped, with
  timestamps and day separators. Rendering uses `textContent` only.
- **Long and multi-paragraph messages** (slice 20): on an ircd in org mode
  (`batch` + `draft/multiline`), a message with line breaks or longer than
  one IRC line is sent as **one** message, blank lines between paragraphs
  included, and arrives, reloads, and searches as one. Thread replies,
  edits, forwards, and scheduled sends work the same way. A message over
  the server's limit (16,384 bytes by default) is not sent: it stays in the
  composer with "This message is N characters over the limit…". Without the
  capability, the old one-message-per-line split is kept. Older messages that
  used the U+2028 line encoding still render as lines. Lists, search
  results, and notifications show a multi-line message on one line.
  Rules: `core/multiline.js`.
- **@mentions**: typing `@` opens a member picker (arrows, Enter/Tab, Escape).
  Mentions are highlighted, more strongly when they mention you.
- **Broadcasts and groups**: in a channel the picker also offers `@channel`,
  `@everyone`, `@here`, and user groups from the sidecar (`GET /v1/groups`).
  They are highlighted as notifying you when you are a recipient, count as
  mentions, and show in Activity (`@channel` / `@here` items jump to the
  message). Sending `@channel` or `@everyone` to a channel with at least the
  sidecar's `broadcast_confirm_threshold` members (default 20) asks first.
- **Echo, history, DMs, away**: local echo is reconciled with `echo-message`
  when the server offers it. History comes from `CHATHISTORY LATEST`, and
  scrolling up runs `BEFORE`. Requests are serialized and batched, deduped by
  msgid, and the scroll position is kept. DMs work with "not online" for 401.
  Away status covers your own (305/306) and others (away-notify and WHO
  `G`/`H`).
- **Outbound pacing** at 24 lines / 10 s, below ircd's default flood limit of 30 / 10 s.

### With the history sidecar (slices 5–9)

When the gateway runs with `--api-upstream` (the
[ircd-history](../sidecar) sidecar), `/config.json` reports
`"apiEnabled": true` and the client adds the features below. After the IRC
sign-in it opens a sidecar session (`POST /v1/session`). The bearer token is
never put in a URL. If the sidecar is down, a notice is shown and chat keeps
working. The client retries every 30 s.

- **Password-only sidecar** (no `session_secret_file`): the token is held in
  memory only. On a 401 the client signs in again once with the in-memory
  password, and sign-out (or closing the page) revokes it with
  `DELETE /v1/session`.
- **Session tickets** (`session_secret_file` on the daemon and the sidecar,
  see [docs/INSTALL.md](../docs/INSTALL.md)): the login answer carries an IRC
  ticket, so the client drops the password from memory and stores only the
  bearer token, in `sessionStorage`, or `localStorage` when **Stay signed
  in** is checked. A reload, and every IRC reconnect, gets a fresh ticket from
  `POST /v1/session/irc-ticket`. Closing the page keeps the token; sign-out
  revokes it and clears storage. An expired or revoked session, or a ticket
  the daemon refuses, returns to the login screen and clears storage.

- **DMs, threads, reactions (5)**: DM list from `/v1/dms`; the New DM picker
  lists `/v1/people` (offline people included); a DM to an unknown name is
  dropped from the sidebar when you leave it. DM history loads and pages from
  the sidecar. Channels you belong to are rejoined from `/v1/channels`.
  Channel history is decorated with sidecar tag info (fetched in chunks of up
  to 100 msgids per page). Messages have a hover/focus toolbar (a tap opens the action sheet on touch screens): react,
  reply in thread, more. Threads (`+draft/reply`) stay out of the main
  timeline, show "N replies", and open in a right panel (full screen on
  mobile) with their own composer and live updates. Reactions are
  `TAGMSG +draft/react`/`+draft/unreact` with chips, counts, your own
  highlighted, and a small picker.
- **Unread and Activity (6)**: badges from `/v1/unread`, live bumps, and a
  30 s reconciliation. Opening a conversation marks it read (`POST /v1/read`)
  and shows a "New messages" divider. "Mark unread" sticks until you leave the
  conversation. The Activity rail item (with a badge) lists mentions, replies,
  and reactions, with paging. Clicking one jumps to the message (or opens its
  thread). Opening the pane marks Activity read.
- **Search (7)**: top-bar search (an icon on mobile) with hints for `in:`,
  `from:`, `on:`, `before:`, `after:`, and the filters `has:file`, `has:link`
  (a web link in the text; an upload's own URL does not count), `has:pin`, and
  `has:reaction`. Filters combine with each other and with words and the other
  modifiers, and a query of only filters works (`has:pin has:reaction`). An
  unknown filter (`has:image`) is named without searching. Results show author, conversation, time,
  and highlighted matches, with "Load more". Errors are shown plainly. Clicking
  a result jumps to it and highlights it, loading `/v1/messages/{msgid}/context`
  when it is not loaded ("Jump to latest" returns). Thread replies open their
  thread.
- **Message links**: "Copy link" in a message's More menu (and the mobile
  action sheet) copies `https://<host>/#/c/<conv>/m/<msgid>`; a thread reply
  copies `#/c/<conv>/t/<root>/m/<reply>`, and `#/c/<conv>` / `#/c/<conv>/t/<root>`
  open a conversation or thread. Opening a link (fresh load, after signing in,
  after a reload, or a later hash change) waits for sign-in and the sidecar,
  then selects the conversation, loads the context if needed, opens the thread
  for replies, and scrolls to and highlights the message (the conversation
  sheet on a phone). The conversation comes from the sidecar, so a DM link
  works for both people. A link that cannot be opened (missing, deleted, not
  yours to see, or malformed) shows one plain error that does not say which.
  The hash is cleared once handled, so a reload does not repeat it. Without
  the sidecar only an already-loaded message can be opened.
- **Forward**: "Forward" in a message's More menu (and the mobile action
  sheet) opens a dialog to pick a joined channel, DM, or group DM (with a
  filter) and add an optional note. It sends one PRIVMSG tagged
  `+dsc/quote=<msgid>` with the note as its text (or "Forwarded a message",
  hidden under the card). Only the msgid travels; the quoted text never does.
  The timeline shows a quote card (author, source conversation, time, text)
  that jumps to the source. Its content comes from the sidecar for each
  viewer: someone who cannot see the source conversation sees "Private
  message unavailable". A live forward shows a neutral loading state until
  the sidecar answers. Forward is hidden while the sidecar is unavailable.
- **Files (8)**: attach button, drag and drop, and pasted images. Files are
  uploaded with `POST /v1/files`, then posted as a PRIVMSG with the URL and
  `+dsc/file=<id>`. Upload progress and a clear "too large" (413) error are
  shown. Images (png, jpeg, gif, webp) display inline from bearer-fetched
  `blob:` URLs, cached per file and revoked on sign-out. Other files get a card
  with a download button. Conversations have Messages / Files / Pins tabs, and
  the uploader can delete a file from the Files tab.
- **Edit, delete, pins, saves (9)**: inline edit (`+dsc/edit`, shown
  "(edited)") and delete with confirmation (`TAGMSG +dsc/delete`, then a
  placeholder) in channels, DMs, and threads. Edits and deletes from anyone
  but the author are ignored. Pins (`PUT`/`DELETE /v1/pins`) show a marker and
  a Pins tab, reconciled every 15 s. "Save for later" adds to the Later rail
  item, with done checkboxes, remove, and jump.
- **Bookmarks**: a bar under the conversation tabs holds the conversation's
  bookmarked links (`/v1/bookmarks`), oldest first, opening in a new tab.
  "+ Bookmark" asks for a link and a title (empty: the site name; a link
  without `http://` gets `https://`). Only `http:` and `https:` links with a
  host are accepted, and the client checks each link again before showing it
  as one. Everyone in the conversation sees them; whoever added one, or a
  channel operator, gets a remove button (in a DM only the adder). The bar
  loads when a conversation opens, refreshes every 15 s, and is hidden when
  the sidecar is off, down, or too old to have bookmarks. On a phone it
  scrolls sideways inside itself.
- **Moderation and channel settings**: the member panel lists connected
  members, then members who are not connected (from
  `/v1/channels/{channel}/members`, shown muted). Someone who leaves or is
  removed disappears at once. A channel operator gets a "⋯" button on every
  other member (and "Moderate…" in the menu or phone action sheet of their
  messages): Make / Remove operator (connected members only), Remove from
  channel, and Ban (`nick!*@*`, also removing them by default), with an
  optional reason. Never offered in group messages or on yourself. **Channel
  settings** in the header's "⋯" menu shows the topic and the description
  (sidecar, up to 500 characters, shown in one line under the header) to
  everyone; operators edit them, see and lift bans, and archive or unarchive
  the channel (only on servers that support it). The server's "not an
  operator", "not in the channel", and "banned" answers read as plain
  sentences.
- **Archived channels**: an archived channel leaves the sidebar (and custom
  sections) and the forward list; Browse channels lists it under
  **Archived**, where it still opens. Inside, the composer is replaced by
  "This channel is archived" (with Unarchive for operators); reactions,
  edit, delete, pins, uploads, bookmark changes, thread replies, scheduled
  send, and typing are off. History, search, permalinks, Copy link, Forward
  to another conversation, and Save for later keep working. Everyone sees an
  archive or unarchive at once.
- **Renaming a channel**: operators use **Rename channel** in Channel
  settings, or `/rename <new-name> [reason]` (servers with
  `draft/channel-rename`). Everyone in the channel follows at once: the open
  conversation, its history, your draft, mutes, notification level,
  bookmarks, pins, and sidebar section move to the new name, and the channel
  shows "alice renamed #old to #new". Links and `in:#old` searches with the
  old name still work for members, a remembered old name is joined under its
  new one, and scheduled messages still go out. Group messages and archived
  channels cannot be renamed; a name already taken and other refusals read
  as plain sentences.
- **Drafts & sent**: unsent composer text (main composer and each thread's
  reply box) is kept per conversation. It is written to `localStorage` at
  once, under a key per account (text only, never credentials), and sent to
  the sidecar (`PUT`/`DELETE /v1/drafts`) after 800 ms of quiet, so it
  survives a reload and follows you to another browser. Sending or erasing
  the text deletes the draft. The sidebar shows a pencil next to
  conversations with a draft. The Home item **Drafts & sent** has three tabs:
  Drafts (open the conversation or thread with the text in place, or delete),
  Scheduled (below), and Sent (your own recent messages from
  `GET /v1/sent`, jump to one). Sign-out drops drafts the sidecar already has
  from this browser; ones it does not have yet are kept and sent at the next
  sign-in.
- **Schedule for later**: when the sidecar has scheduled send (`irc_upstream`
  in its config; `GET /v1/scheduled` answers 200), a clock button sits beside
  Send in the main composer and the thread reply box. It opens a picker (In 1
  hour, Tomorrow at 9:00, Monday at 9:00, or a date and time); once the
  sidecar accepts the message (`POST /v1/scheduled`) the composer and its
  draft clear. Slash commands cannot be scheduled. The **Scheduled** tab of
  Drafts & sent lists your own scheduled messages: pending ones can be
  edited (text and time), sent now, or canceled; failed ones show the
  sidecar's reason and can be rescheduled, sent now, or removed; sent and
  canceled ones can be removed. The sidecar posts due messages itself over
  IRC (signed in as you with a short-lived session ticket), so the page does
  not need to stay open. While a message is due the tab refreshes every 2 s
  until the outcome shows. Without scheduled send on the sidecar the button
  stays hidden and the tab says so.
- **Reminders** (sidecar `/v1/reminders`; hidden when an older sidecar
  answers 404): **Remind me about this** in a message's menu (In 20 minutes,
  In 1 hour, In 3 hours, Tomorrow at 9:00, Next Monday at 9:00, or a date and
  time, with an optional note), `/remind me <what> in 20 minutes`,
  `… at 15:00` (`3pm` works; a time already past means tomorrow), or
  `… tomorrow` (9:00). The Later view has a **Reminders** section above the
  saved messages: add one (**New reminder**), view its message, mark it
  done, reschedule (also "Remind again" for a done one), or delete it. The
  sidecar fires a reminder once when due, holding it through do-not-disturb
  and quiet hours; a reminder about a message you can no longer see (deleted,
  or you left) keeps only your note. A due reminder adds a badge to Later
  (rail and bottom nav), shows an in-app notice (View, Done, dismiss), and,
  with Web Push off and notifications allowed, a desktop notification; with
  Web Push on the service worker shows the `reminder` push instead. A click
  opens the message, or Later for a reminder with only a note.
- **Also send to #channel**: under the thread reply box, a checkbox ("Also
  send to #channel", "Also send as direct message" in a DM) sends the next
  reply to the conversation too (client tag `+dsc/broadcast`). It stays in
  the thread and also appears in the main timeline marked "replied to a
  thread" with a **View thread** link; it counts as a new top-level message
  for unread counts and "All new messages" alerts (one alert per person).
  The box clears after each reply; a scheduled reply keeps it.
- **Unreads and Catch Up**: the Home item **Unreads** lists unread messages
  (`GET /v1/unreads/feed`) grouped by channel, DM, and group DM (by its
  name, never `#gdm-…`), newest first, drawn like the timeline. Each group
  can be collapsed, opened at its first unread message, or marked read
  (`POST /v1/read` up to the newest message shown; the sidebar badge clears).
  **Mark all read** uses `POST /v1/read/all`. Muted conversations are left
  out. New messages join the list while it is open, and opening it does not
  mark the conversation behind it read. On a phone it is **Catch up**: one
  conversation at a time with "N of M", Mark as read (next), Keep unread,
  and Open; back from a conversation continues where you were. An older
  sidecar without the feed shows counts only; "You're all caught up" when
  nothing is left.
- **Threads**: the Home item **Threads** lists threads you started or
  replied to (`GET /v1/threads`), latest reply first, with the root, its
  newest replies, the reply count, Load more, Open thread, and an inline
  reply box (sent with `+draft/reply` to the root; its text is the thread's
  draft, and survives live updates). Threads with new replies get a dot and
  are marked read while the view is on screen
  (`POST /v1/threads/{root}/read`); the dot stays until you leave the view.
  Opening a thread pane anywhere marks that thread read too. New replies
  show up live; a reply to a thread not listed yet refetches the list after
  a moment (the sidecar ingests with a small lag).
- **Profiles and custom status**: the user menu's **Edit profile** sets a
  display name, title, bio, time zone (from the browser's list), and an
  avatar (PNG, JPEG, or WebP up to 2 MB; previewed, uploaded on Save, or
  removed). **Set a status** picks an emoji (custom emoji included) and text,
  clears after 30 min / 1 h / 4 h / today / never, and can also mark you away
  over IRC; clearing the status ends an away it set. `/status [emoji] text`
  sets one with no expiry, `/status clear` clears it, bare `/status` opens the
  dialog. Display names replace nicks in message headers, the member list,
  the DM sidebar, the DM title, and next to your own name (nicks still drive
  mentions and IRC addressing; with no display name the nick shows exactly as
  before). Statuses show as an emoji (a speech bubble for text only) with the
  text and expiry as a tooltip; expired ones are hidden. Avatars are fetched
  with the bearer token as `blob:` URLs (revoked when replaced and on
  sign-out); without one the colored initial stays. Clicking an author name
  or avatar opens a profile card (local time, presence, status, Message;
  your own card offers Edit profile and Set a status, and shows paused
  notifications); in the member list the small avatar opens it while the row
  still opens a DM. Profiles load at sign-in and on the 15 s reconcile poll;
  an older sidecar without `/v1/profiles` keeps nicks and initials. Logic:
  `core/profiles.js`.
- **Instant updates**: changes made by someone else, or by you in another
  tab or device, show up within about a second instead of at the next poll:
  profiles, statuses, and avatars; who is in do-not-disturb; bookmarks and
  pins of the open conversation; channel descriptions, archive state, and
  members; group DM names; user groups; custom emoji; and your own
  notification settings, mutes, levels, followed threads, drafts, Saved,
  sidebar sections, read state, and scheduled messages. The client keeps
  one long poll (`GET /v1/changes`) open while signed in and the page is
  visible, refetches only what a hint names, and backs off on errors. A
  draft you are still typing is never replaced by another tab's. The 15 s
  and 30 s polls stay on as a safety net (quiet hours starting on the clock
  rely on them) and are all you get with an older sidecar. The app root
  (`data-testid="app-shell"`) carries `data-change-feed` = `live`,
  `paused` (page hidden), or `off`. Logic: `core/changes.js`.
- **Link previews**: a new message with http(s) links (outside code, up to
  three) gets a compact card under it: site, title, description, and an
  image. The sidecar fetches the page and image itself (`[link_previews]`,
  on by default, never private addresses) and serves the image to signed-in
  members only, so your browser never contacts the site; cards appear a
  moment after the message. Replayed old history gets no previews. The
  author can drop them with **Remove link previews** in the message menu;
  an edit refreshes them. **Show link previews** in the user menu turns
  cards off for your account (stored on the sidecar, so every device
  follows). Hidden when the sidecar has previews disabled or is older.
  Logic: `core/previews.js`.

Without the sidecar (`apiEnabled: false`) these controls are hidden and the
shell behaves as in slice 4. Thread replies then show inline.

Known limit: the client relies on ircd `[org] enabled`, which keeps
`+dsc/edit` lines out of CHATHISTORY. Without org mode an edit line replays
as a separate message after a reload.

## Layout

| Path | What |
|------|------|
| `public/` | Everything the browser loads. `index.html`, `css/`, `js/` |
| `public/js/core/` | Pure modules: IRC parsing, caps, SASL, pacing, state reducer, history, messages, text. No DOM. |
| `public/js/core/api.js` | Sidecar HTTP client: in-memory token, 401 re-login, ingest-lag retry, every route |
| `public/js/core/features.js` | Slices 5–9 on top of the IRC controller: DMs, threads, unread, Activity, search, files, pins, saves, drafts and sent |
| `public/js/core/drafts.js` | Per-account draft store in Web Storage: unsynced edits, pending deletes, merge with the sidecar copy |
| `public/js/core/triage.js` | Home Unreads (with Catch Up) and Threads: feed and thread lists, mark read, live merges |
| `public/js/core/scheduled.js` | Scheduled send: the caller's `/v1/scheduled` list and actions, time presets, local date-time helpers |
| `public/js/core/previews.js` | Link previews: normalizing the sidecar's `previews`, who may remove them, the per-account on/off setting |
| `public/js/core/reminders.js` | Reminders: the caller's `/v1/reminders` list and actions, presets, the `/remind` parser, due detection |
| `public/js/core/meta.js` | Message metadata: reply/react tags, reactions, edits, deletes, sidecar merges, timeline selectors |
| `public/js/core/files.js`, `search.js` | File helpers and blob-URL cache; search hints, `has:` filters, and safe highlighting |
| `public/js/core/bookmarks.js` | Conversation bookmarks: URL and title rules, the open conversation's list, add and remove |
| `public/js/core/moderation.js` | Kick, ban, and operator actions; channel settings and descriptions; archived channels; offline members |
| `public/js/core/rename.js` | Channel rename: who may rename, name checks, plain-word refusals, rekeying client state, earlier-name aliases |
| `public/js/core/mobile.js` | Mobile shell decisions: bottom nav, sheet stack, message actions, viewport box, connection banner |
| `public/js/core/permalink.js` | Message links: hash routes, building and copying links, opening a link once signed in |
| `public/js/core/switcher.js` | Quick switcher and shortcuts: candidates, fuzzy matching and ranking, recent visits, unread cycling, key mapping |
| `public/js/ui/` | Thin DOM rendering and event wiring (`app.js`, `messages-view.js`, `panels.js`, `icons.js`, `mobile-shell.js`, `schedule-dialog.js`, `remind-dialog.js`, `switcher.js`) |
| `public/manifest.webmanifest`, `public/sw.js`, `public/icons/` | PWA install: manifest, shell-only service worker, icons |
| `gateway/gateway.py` | Static files, `/config.json`, `/irc` WebSocket proxy, `/api/` proxy |
| `tests/*.test.mjs` | `node:test` unit and integration tests |
| `tests/test_gateway.py` | Gateway tests (`unittest`) |
| `tools/make-icons.mjs` | Redraws the PWA icon PNGs (no dependencies) |
| `tools/coverage.mjs` | Runs the JS tests with coverage and fails below 90% on `public/js/core/` |
| `tools/e2e/shell_e2e.py` | Playwright end-to-end run against a real ircd |
| `tools/e2e/features_e2e.py` | Playwright end-to-end run of slices 5–9 against ircd (org mode) + ircd-history |

## Quick start (lab)

```bash
# 1. ircd with a WSS listener (see the ircd LAB.md on org-chat); note its cert.
# 2. The gateway, on loopback, in front of it:
python3 gateway/gateway.py \
  --listen 127.0.0.1:8443 --tls-cert certs/cert.pem --tls-key certs/key.pem \
  --irc-upstream wss://127.0.0.1:7668/ --irc-ca certs/cert.pem --irc-tls-name localhost \
  --workspace "Org chat" --default-channel '#general'
# 3. Open https://127.0.0.1:8443/ and sign in with an ircd [[accounts]] entry.
```

For slices 5–9, run ircd with `[org] enabled = true` and `[event_log]` on,
start `ircd-history --config sidecar.toml` (its `event_log` is ircd's, and
`accounts_file` may be the ircd config), and add
`--api-upstream http://127.0.0.1:7680` to the gateway.

Set ircd `[websocket] allowed_origins` to the exact page origin
(`https://127.0.0.1:8443` above).

## Runtime config

The gateway serves `/config.json`:

```json
{"workspace": "Org chat", "ircUrl": "/irc", "apiUrl": "/api",
 "defaultChannels": ["#general"], "allowInsecure": false, "apiEnabled": true}
```

`apiEnabled` is `true` when the gateway has `--api-upstream` (a boolean in a
client config file overrides it). Only a JSON `true` turns the sidecar
features on.

`sendLimit` (optional, default 24) is how many IRC lines the client sends per
10 seconds. Keep it below ircd's `flood_lines_per_window`. Messages go out
ahead of background queries such as WHO and history.

`ircUrl` is resolved against the page origin (`wss:` on https pages). It may
also be an absolute `wss://` URL on another host. `apiUrl` may be a same-origin
path such as `/api`, or an absolute `https://` URL on the sidecar host. With
`allowInsecure: false` (the default) the client will not send SASL credentials
over `ws:`. A static host that is not using the gateway must ship this
`config.json` itself. If the file is missing, the client falls back to
same-origin `/irc` and `/api` and leaves sidecar features off.

## Tests

See [docs/TESTING.md](docs/TESTING.md). In short:

```bash
npm test                 # or: node --test tests/*.test.mjs
node tools/coverage.mjs  # tests + line coverage gate (90%) on public/js/core/
python3 -m unittest discover -s tests -p 'test_*.py' -v
IRCD_BIN=/path/to/ircd python3 tools/e2e/shell_e2e.py --shots e2e-shots
IRCD_BIN=/path/to/ircd IRCD_HISTORY_BIN=/path/to/ircd-history \
  python3 tools/e2e/features_e2e.py --shots e2e-shots
```

## Deploying

See [docs/DEPLOY.md](docs/DEPLOY.md): run the gateway on loopback behind nginx with TLS,
with ircd's WSS listener as the upstream.

## License

See `LICENSE`, `LICENSE-AGPL-3.0`, and `LICENSE-CC-BY-SA-4.0`.
