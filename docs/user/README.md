# Toight user guide

Toight is team chat. You talk with your team in **channels** (shared rooms for a topic, team, or project) and in **direct messages** (private conversations with one person or a small group). You can use it in a web browser, install it on your phone's home screen, or use the Android app.

This guide is for people who use Toight. If you run a Toight server, see the [server documentation](../README.md) and the [installation guide](../INSTALL.md).

## Start here

1. [Getting started](getting-started.md): sign in, stay signed in, sign out.
2. [Finding your way around](finding-your-way.md): the screen on a computer and on a phone.
3. [Writing messages](writing-messages.md): formatting, emoji, mentions, drafts, scheduled messages.

## All pages

| Page | What it covers |
|------|----------------|
| [Getting started](getting-started.md) | Signing in, **Stay signed in**, signing out, connection messages |
| [Finding your way around](finding-your-way.md) | The rail, sidebar, header, panels, the phone layout, the **Jump to…** switcher |
| [Channels](channels.md) | Browsing, joining, creating, private channels, inviting, leaving, topic, description, bookmarks, members, the Files and Pins tabs |
| [Direct and group messages](direct-messages.md) | One-to-one messages, group messages, adding people, renaming, leaving |
| [Encrypted direct messages](encrypted-messages.md) | Turning on encryption, the lock, security codes, linking devices, resetting, what it does not protect |
| [Writing messages](writing-messages.md) | The message box, formatting, line breaks, emoji, mentions, typing indicator, drafts, scheduled messages |
| [Working with messages](working-with-messages.md) | Threads, following, reactions, editing, deleting, pins, saving, marking unread, links, forwarding, reminders |
| [Files and link previews](files-and-links.md) | Attaching files, images, downloads, the Files tab, link previews |
| [Search](search.md) | The search box and every filter |
| [Staying on top](staying-on-top.md) | Unread counts, Unreads and Catch up, Activity, Threads, Later, Drafts & sent, sidebar sections |
| [Notifications](notifications.md) | Turning notifications on, levels, keywords, mute, pausing, quiet hours |
| [Profile, status, and presence](profile-and-status.md) | Display name, photo, time zone, status, away, profile cards |
| [Channel admin and moderation](channel-admin.md) | Operators, removing and banning people, channel settings, renaming, archiving |
| [Phones and the Android app](phones-and-android.md) | Installing to a home screen, the Android app, notification delivery choices |
| [Keyboard shortcuts](keyboard-shortcuts.md) | Every shortcut |
| [Slash commands](slash-commands.md) | Every `/` command |
| [Troubleshooting and FAQ](troubleshooting.md) | Common problems and questions |
| [Known limits](known-limits.md) | What Toight does not do, and fixed limits |

## Features that depend on your server

Your administrator decides which parts of Toight are turned on. If a feature in this guide is missing for you, this table is the likely reason. Ask your administrator.

| Feature | What it needs |
|---------|---------------|
| Threads, reactions, search, files, Activity, Later, Unreads, Threads view, Drafts & sent, pins, bookmarks, forwarding, profiles and statuses, custom emoji, notification settings, mute, sidebar sections, link previews | The **history service**. Without it you can still chat in channels and direct messages, but the rest is hidden. When it is set up but briefly down, Toight shows "History, threads, search, and files are unavailable right now. Chat still works." |
| Notifications while Toight is closed (push) | Push set up on the server. Without it, you can still get notifications while Toight is open in a browser tab. |
| Message text inside push notifications | An administrator setting. By default a push notification shows only who sent the message and where. |
| **Stay signed in**, and staying signed in after a page reload | Saved sign-in set up on the server. Without it, reloading the page returns you to the sign-in screen. |
| **Schedule for later** (the clock button beside **Send**) | Scheduled sending set up on the server. |
| Link previews | On by default. Your administrator can turn them off. |
| **Encryption** in direct messages | Turned on by your administrator. Off by default. |
| Largest file you can upload | Set by your administrator (20 MB unless they changed it). |
| Group mentions such as `@oncall` | Groups defined by your administrator. |
| Renaming and archiving channels, and sending long or multi-paragraph messages as one message | Features of the chat server that your administrator must have turned on. |
| Channels you join automatically when you sign in | Chosen by your administrator. |
