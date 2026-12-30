# Known limits

What Toight does not do, and the fixed limits you may run into. Limits marked "server" can be changed by your administrator; the others are built in.

## Contents

- [Things Toight does not do](#things-toight-does-not-do)
- [Accounts and devices](#accounts-and-devices)
- [Phones and the Android app](#phones-and-the-android-app)
- [Calls](#calls)
- [Search](#search)
- [Size and count limits](#size-and-count-limits)

## Things Toight does not do

- No sign-up, password change, or password reset in the app. Your administrator manages accounts.
- No read receipts.
- No automatic away: you are away only when you set it.
- `@here` notifies everyone in the channel, not only people who are active.
- No video calls, group calls, calls in channels, or screen sharing. Calls are voice only, between two people, from a direct message, and only if your administrator turned them on.
- Channels cannot be deleted (only archived), and cannot be switched between private and public after they are created.
- There is no control to let everyone change a channel's topic.
- You can edit and delete only your own messages.
- Typed emoji names such as `:thumbsup:` stay as text unless you pick them from the suggestions; only custom emoji names turn into pictures by themselves.
- Without the history service, most features are hidden. See [Features that depend on your server](README.md#features-that-depend-on-your-server).

## Accounts and devices

- Your account can be connected from one place at a time. Opening Toight on a second device or browser disconnects the first, and the two can keep disconnecting each other until you close one. See [Using Toight in more than one place](getting-started.md#using-toight-in-more-than-one-place).
- When a scheduled message is sent, your open Toight briefly reconnects.
- **Stay signed in** needs saved sign-in to be set up on the server.

## Phones and the Android app

- On a phone's on-screen keyboard, **Enter** sends the message. There is no separate key for a new line, so to send a multi-line message from a phone you need a hardware keyboard (**Shift+Enter**) or to paste text that already has line breaks.
- The Android app cannot download files. Use a browser.
- The Android app needs Android 8.0 or later. On phones with an outdated built-in web component, the app works without notifications.
- There is no iPhone app. Add Toight to the Home Screen from Safari instead.
- On iPhone and iPad, web notifications work only for Toight added to the Home Screen.

## Calls

- One call at a time. Someone who calls you during a call is told you are on another call.
- On phones, keep Toight on screen during a call. Switching apps or turning the screen off may end it.
- A call ends if the server restarts, or if one side loses its connection for about 40 seconds.
- Calls are not recorded, and there is no voicemail.
- Some networks (for example guest Wi-Fi that allows only web browsing) block calls.
- The audio is encrypted between the two of you, but the server operator can see who called whom, when, and for how long.

## Search

- Words match whole words only; there is no matching on the start of a word (`plan` does not find "planning").
- `on:`, `before:`, and `after:` use UTC days, not your local time zone.
- Searches are limited to 1,024 bytes.

## Size and count limits

| What | Limit |
|------|-------|
| File upload | 20 MB (server) |
| Message length | 16,384 bytes and 200 lines (server) |
| Group message | You plus up to 8 people |
| Profile photo | PNG, JPEG, or WebP, 2 MB |
| Custom emoji | PNG, JPEG, GIF, or WebP, 256 KB; names 2–32 characters |
| Display name / title / bio | 64 / 80 / 280 characters |
| Status text | 120 characters |
| Channel name | 50 characters |
| Channel topic | 390 characters |
| Channel description | 500 characters |
| Bookmarks per conversation | 50 |
| Bookmark title / link | 120 / 2,048 characters |
| Forward note | 400 characters |
| Keywords | 20, each 2–60 characters |
| Scheduled messages waiting | 50 |
| Open reminders | 200; notes up to 1,000 characters; up to one year ahead |
| Sidebar sections | 30 sections, names up to 60 characters, 200 conversations each |
| Link previews | Up to 3 per message |
| `@channel` / `@everyone` confirmation | Asked in channels with 20 or more members (server) |
| Away message | 200 characters |
| Ringing before a call counts as missed | 45 seconds (server) |
