# Notifications

## Contents

- [Turn notifications on](#turn-notifications-on)
- [What notifies you](#what-notifies-you)
- [What a notification shows](#what-a-notification-shows)
- [Notification settings](#notification-settings)
  - [Notify me about](#notify-me-about)
  - [Replies in threads I follow](#replies-in-threads-i-follow)
  - [Keywords](#keywords)
  - [Quiet hours](#quiet-hours)
  - [Exceptions](#exceptions)
- [Change one conversation](#change-one-conversation)
- [Mute a conversation](#mute-a-conversation)
- [Pause notifications](#pause-notifications)
- [When other people pause](#when-other-people-pause)

Everything on this page except turning notifications on in the browser needs the history service.

## Turn notifications on

Toight never asks for permission by itself. To turn notifications on:

1. Open your menu (your name at the bottom of the sidebar).
2. Select **Enable notifications**.
3. Allow notifications when your browser or phone asks.

**Enable notifications** disappears once you have allowed or blocked notifications. How they arrive depends on your server:

- **With push set up on the server:** notifications arrive even when Toight is closed. Each browser or device you enable is registered separately, and signing out stops notifications to that device.
- **Without push:** you get notifications only while Toight is open in a browser tab that is in the background (another tab is showing, or the window is minimized).

If it does not work, Toight tells you why:

| Message | What to do |
|---------|------------|
| Notifications are blocked for this site in your browser settings. | Allow notifications for your Toight address in your browser's site settings, then reload. |
| Too many devices get notifications. Sign out on one you no longer use. | Sign out of Toight on an old device or browser. |
| Notifications could not be turned on. Try again later. | Try again later. Tell your administrator if it keeps happening. |

On iPhone and iPad, Safari offers web notifications only to sites added to the Home Screen; see [Phones and the Android app](phones-and-android.md#add-toight-to-your-home-screen). For the Android app, see [Notification delivery](phones-and-android.md#notification-delivery).

## What notifies you

A new message from someone else notifies you when it is one of these:

1. **A mention of you:** your name (`@yourname`), a group you are in, `@channel`, `@everyone`, or `@here` in a channel, or one of your [keywords](#keywords).
2. **A reply in a thread you follow**, if **Replies in threads I follow** is on. See [Follow a thread](working-with-messages.md#follow-a-thread).
3. **A direct message** to you (one-to-one).
4. **Any new message** (not a thread reply) in a channel or group message set to "All new messages" or "Everything".

A thread reply that was also sent to the conversation counts as a new message in the conversation.

Nothing notifies you while you have [paused notifications](#pause-notifications) or are in [quiet hours](#quiet-hours). A [muted conversation](#mute-a-conversation) notifies you only if you chose **Mute, but notify me on mentions** and the message mentions you.

## What a notification shows

A notification names the sender and the conversation. Its text is one of "Mentioned you", "Sent you a message", "Replied in a thread", or "New message", unless the message text is included:

- Notifications shown while Toight is open in a tab include a one-line preview of the message.
- Push notifications include the message text only if your administrator turned that on.

Selecting a notification opens the message (a thread reply opens in its thread). If the message is gone, the conversation opens.

## Notification settings

Open your menu and select **Notification settings**. Change what you want and select **Save**.

### Notify me about

- **Direct messages and mentions** (the default): channels notify you only for mentions and keywords.
- **Everything**: every new message in your channels notifies you, except replies in threads you do not follow.

Group messages notify you for everything unless you change them. Direct messages always notify you.

### Replies in threads I follow

When checked, new replies in threads you follow notify you. They still show in [Activity](staying-on-top.md#activity) either way.

### Keywords

Keywords are words or phrases that notify you like a mention, for example your project's name.

- Type a word or phrase in **Add a word or phrase** and press **Enter** or select **Add**. Select **×** to remove one. Then select **Save**.
- A keyword matches whole words, ignoring capitals: `deploy` matches "Deploy failed" but not "deployment".
- Keywords work in channels and group messages, not in one-to-one direct messages, and never on your own messages. In a thread reply, a keyword counts only if you follow the thread.
- Matches are highlighted in messages and appear in Activity tagged **Keyword**.
- Up to 20 keywords, each 2 to 60 characters with at least one letter or digit.

### Quiet hours

Check **Pause notifications every day** and set **From** and **to**, for example 22:00 to 08:00. Notifications are held back during those hours every day, in your local time. Start and end must be different.

While quiet hours are on, your menu shows "Quiet hours until 08:00" (with your end time) and a **Turn off quiet hours** button.

### Exceptions

This lists every conversation with its own notification level or a mute, for example "All new messages · Muted". Select **Reset** to go back to your defaults for that conversation. With none, it says "No conversation has its own setting. Use the Notifications menu in a conversation to change one."

## Change one conversation

To set one channel or group message differently from your default:

1. Open it and select **Notifications** in the header (on a phone: **⋯** > **Notifications…**).
2. Under **Notify me about**, pick **All new messages**, **Just mentions**, or **Default** (the default shows in brackets).

In a direct message this menu only says "Direct messages always notify you."

## Mute a conversation

Mute a conversation to stop it from notifying you and from showing as unread.

1. Select **Mute** in the header (on a phone: **⋯**), or type `/mute`.
2. Pick **Mute**, or **Mute, but notify me on mentions**.

A muted conversation is dimmed in the sidebar with a crossed-out bell and shows no unread count. With **Mute, but notify me on mentions**, mentions of you (by name or through a group you are in) still show and notify you. To undo, select **Unmute** in the header, or type `/mute` again.

Muted conversations are left out of [Unreads](staying-on-top.md#unreads) and skipped by the [unread shortcuts](staying-on-top.md#jump-between-unread-conversations).

## Pause notifications

Pause all notifications for a while, for example during a meeting.

1. Open your menu.
2. Under **Pause notifications**, pick **30 minutes**, **1 hour**, **2 hours**, or **Until tomorrow** (9:00 the next morning).

Or type `/dnd 30m`, `/dnd 1h`, `/dnd 2h`, or `/dnd tomorrow`. `/dnd` alone pauses for 1 hour.

While paused, a crescent moon shows next to your name and your menu says "Notifications paused until …". To end it early, select **Resume notifications** or type `/dnd off`.

The last choice, **Quiet hours (22:00–08:00)**, opens Notification settings with [quiet hours](#quiet-hours) turned on so you can adjust the times. `/dnd quiet` turns on quiet hours from 22:00 to 08:00 directly. Once set, the menu item shows your own times.

Reminders that come due while you are paused are delivered when the pause ends.

## When other people pause

When someone has paused notifications or is in quiet hours, a crescent moon shows next to their name in the direct message list and the member list, and on their profile card. In a direct message with them, a note above the message box says they "may not see your message right away". Your messages are still delivered.
