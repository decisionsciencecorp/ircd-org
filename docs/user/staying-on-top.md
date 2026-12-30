# Staying on top

Toight has several places that collect what needs your attention. Except for the sidebar counts and the quick switcher, they need the history service.

## Contents

- [Unread marks in the sidebar](#unread-marks-in-the-sidebar)
- [Jump between unread conversations](#jump-between-unread-conversations)
- [Unreads](#unreads)
- [Catch up on a phone](#catch-up-on-a-phone)
- [Activity](#activity)
- [Threads](#threads)
- [Later: saved messages and reminders](#later-saved-messages-and-reminders)
- [Drafts & sent](#drafts--sent)
  - [Drafts](#drafts)
  - [Scheduled](#scheduled)
  - [Sent](#sent)
- [Sidebar sections](#sidebar-sections)
- [The browser tab title](#the-browser-tab-title)

## Unread marks in the sidebar

- A conversation with unread messages shows in bold with a number. A highlighted number counts messages that mention you.
- **Unreads** at the top of the sidebar shows how many conversations are unread.
- **Threads** shows a dot when a thread you are in has new replies.
- When you open a conversation, it is marked read, and a **New messages** line shows where you left off.
- A muted conversation shows no unread marks. If you muted it with **Mute, but notify me on mentions**, mentions of you still show. See [Mute](notifications.md#mute-a-conversation).

## Jump between unread conversations

Press **Alt+Shift+↓** for the next unread conversation and **Alt+Shift+↑** for the previous one (on a Mac, **⌥⇧↓** and **⌥⇧↑**). They follow the order of the sidebar, wrap around at the end, and skip muted conversations. If nothing is unread, Toight says "No unread conversations."

You can also press **Ctrl+K** (**⌘K**): with nothing typed, unread conversations are listed first. See [Jump to a conversation](finding-your-way.md#jump-to-a-conversation).

## Unreads

Select **Unreads** in the sidebar to read everything new in one place, without opening each conversation.

- Unread messages are grouped by channel, direct message, and group message. Each group shows its counts (for example "4 new messages · 1 mention") and the messages themselves.
- The top line says how many new messages there are and in how many conversations. **Mark all read** clears them all.
- Each group has **Open** (opens the conversation at the first unread message), **Mark as read**, and a button to collapse or expand it.
- If a group has more unread messages than fit, it says "Older unread messages are in the conversation."
- Muted conversations are left out.
- New messages are added while the view is open. Looking at Unreads does not mark anything read; only **Mark as read**, **Mark all read**, or opening the conversation does.
- When nothing is left, it says "You're all caught up".

## Catch up on a phone

On a phone, **Unreads** is called **Catch up** and shows one conversation at a time, with a counter such as "2 of 5".

- **Mark as read** marks it read and moves to the next one.
- **Keep unread** moves on and leaves it unread.
- **Open** opens the conversation. Going back returns you to where you were in Catch up.

At the end it says "That's everything. You kept N conversations unread." with **Start over**.

## Activity

Select **Activity** in the rail or bottom bar. It lists, newest first:

| Item | Meaning |
|------|---------|
| *name* mentioned you in … | Someone wrote `@yourname`, or mentioned a group you are in. |
| *name* replied in a thread in … | A new reply in a thread you follow. |
| *name* reacted … to your message in … | A reaction to one of your messages. |
| *name* notified everyone in … (tagged **@channel**) | Someone used `@channel` or `@everyone`. |
| *name* notified everyone here in … (tagged **@here**) | Someone used `@here`. |
| *name* used one of your keywords in … (tagged **Keyword**) | A message matched one of your [keywords](notifications.md#keywords). |

Select an item to jump to the message (a reply opens in its thread). New items are highlighted and counted on the **Activity** button; opening Activity marks them seen. Select **Load more** for older items. When there is nothing, it says "Nothing new. Mentions, @channel and @here, keywords, thread replies, and reactions show up here."

## Threads

Select **Threads** in the sidebar to see threads you started or replied to, the one with the latest reply first.

- Each shows the conversation, the number of replies, the first message, and the newest replies. A button such as **4 earlier replies** opens the whole thread.
- Type in the **Reply…** box and select **Reply** (or press **Enter**) to answer without leaving the list. What you type there is the same draft as in the thread panel.
- **Open thread** opens it in its conversation. **Follow** / **Unfollow** controls notifications for it.
- Threads with new replies have a dot. They are marked read while the Threads view is on screen; the dot stays until you leave the view.
- Select **Load more** at the bottom for older threads.

## Later: saved messages and reminders

Select **Later** in the rail or bottom bar. It has two parts.

**Reminders** (when your server has them):

- **New reminder** creates a reminder that is not tied to a message.
- Each reminder shows what it is about and when it is due. Due reminders come first, then upcoming ones, then finished ones.
- **View** opens the message, **Done** marks it finished, **Reschedule** (or **Remind again** for a finished one) picks a new time, and the trash button deletes it.

See [Reminders](working-with-messages.md#reminders).

**Saved** messages, from **Save for later**:

- Each shows the author, the conversation, the text, and the time.
- Check the box to mark one done (it stays in the list); uncheck it to undo.
- **View** opens the message. The trash button (**Remove from Later**) removes it.
- Select **Load more** for older saved messages.

## Drafts & sent

Select **Drafts & sent** in the sidebar. It shows how many drafts you have, and has three tabs.

### Drafts

Every unsent message you left in a message box, with where it was going ("To #channel", "(thread reply)" for a thread) and when you last changed it. Select one to open the conversation or thread with your text in place. The trash button (**Delete draft**) deletes it. With none, it says "No drafts. Anything you leave unsent in a composer is kept here."

### Scheduled

Messages you [scheduled for later](writing-messages.md#schedule-a-message-for-later), with where they go and their state:

| State | What you can do |
|-------|-----------------|
| Sends *day* at *time* | **Edit** (change the text or time), **Send now**, **Cancel** (asks first) |
| Sending now… | Wait a moment; the result appears by itself. |
| Not sent, with a reason | **Reschedule**, **Send now**, **Remove** |
| Sent *day* at *time* | **Remove** (removes it from this list; the message stays in the conversation) |
| Canceled | **Remove** |

If your server does not have scheduled sending, the tab says "Scheduled send is not set up on this server."

### Sent

Your own recent messages, newest first, with where they went. Select one to jump to it. Select **Load more** for older ones.

## Sidebar sections

Sections let you group conversations in your sidebar your own way, for example "Projects" or "Clients". They are personal: nobody else sees them, and they follow your account to your other devices.

**Create a section:** select **Create section** at the bottom of the sidebar lists, enter a **Name**, and select **Create**.

**Move a conversation into a section:**

1. Right-click the channel, direct message, or group message in the sidebar, or open it and choose **⋯** > **Move to section…** (this is the way on a phone).
2. Pick a section, **New section…**, or **Move back to Channels** (or **Move back to Direct messages**).

**Collapse a section:** select its title. A collapsed section still shows conversations with unread messages and the one you have open.

**Rename or delete a section:** select the **⋯** next to its title, then **Rename section** or **Delete section**. Deleting a section moves its conversations back under **Channels** and **Direct messages**.

Notes:

- A conversation in a section is shown only there, not also under **Channels** or **Direct messages**.
- When you select **DMs** in the rail, every direct message is listed, whatever section it is in.
- Limits: 30 sections, section names up to 60 characters, and 200 conversations per section.
- Sections need the history service. Without it, **Create section** is hidden.

## The browser tab title

When something that would notify you arrives while Toight's tab is in the background (a direct message or a mention, for example), the tab title starts with a dot, such as "● Toight". It clears when you come back to the tab. It follows the same rules as [notifications](notifications.md#what-notifies-you), so muted conversations and paused notifications do not set it.
