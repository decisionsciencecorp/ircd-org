# Working with messages

## Contents

- [Message actions](#message-actions)
- [Threads](#threads)
- [Follow a thread](#follow-a-thread)
- [Reactions](#reactions)
- [Edit a message](#edit-a-message)
- [Delete a message](#delete-a-message)
- [Pin a message](#pin-a-message)
- [Save for later](#save-for-later)
- [Mark unread](#mark-unread)
- [Copy a link to a message](#copy-a-link-to-a-message)
- [Forward a message](#forward-a-message)
- [Reminders](#reminders)
- [Messages from apps](#messages-from-apps)

## Message actions

**On a computer:** point at a message (or click it). A small toolbar appears with **Add reaction**, **Reply in thread**, and **More actions** (**⋯**). **More actions** opens a menu.

**On a phone or tablet:** tap a message. A sheet opens with a row of quick reactions and the same actions. Select **Cancel** to close it.

The full list, in menu order. Each item appears only when it applies:

| Action | When you see it |
|--------|-----------------|
| **Add reaction** | Phone and tablet sheet. On a computer it is the smiley button in the toolbar. |
| **Reply in thread** | Messages in the main conversation. |
| **Follow thread** / **Unfollow thread** | Messages that start a thread. |
| **Edit message** | Your own messages. |
| **Pin to conversation** / **Unpin from conversation** | All messages. |
| **Save for later** | All messages. |
| **Remind me about this** | When your server has reminders. |
| **Mark unread** | Messages in the main conversation. |
| **Copy link** | All messages. |
| **Forward** | When the history service is available. |
| **Remove link previews** | Your own messages that have preview cards. |
| **Moderate…** | Channel operators, on other people's messages. See [Channel admin](channel-admin.md#remove-or-ban-someone). |
| **Delete message** | Your own messages. |

Most actions need the history service. In an archived channel, reacting, editing, pinning, and deleting are not offered.

## Threads

A thread keeps a side discussion about one message out of the main conversation.

**Start or reply to a thread:**

1. Choose **Reply in thread** on a message.
2. The **Thread** panel opens on the right (on a phone, as its own page). It shows the original message, the number of replies, and the replies.
3. Type in the **Reply…** box and press **Enter**.

Under a message with replies, a link such as **3 replies** opens its thread. Close the panel with **×** (on a phone, the back arrow).

**Also send to the conversation:** under the thread's reply box is a checkbox, **Also send to #channel** (in a direct message, **Also send as direct message**; in a group message, **Also send to the group**). When checked, your next reply also appears in the main conversation, marked "replied to a thread" with a **View thread** link. In the thread it is marked "Also sent to the conversation". The box clears after each reply.

Threads need the history service. Without it, replies show in the main conversation.

## Follow a thread

When you follow a thread, new replies in it notify you and show up in **Activity**. You follow a thread automatically when you:

- started it,
- replied to it,
- were mentioned by name in it, or
- it is in a one-to-one direct message.

To change this, use **Follow** / **Unfollow** in the thread panel header, **Follow thread** / **Unfollow thread** in the message menu, or the button in the [Threads view](staying-on-top.md#threads). To stop thread notifications altogether, see [Notification settings](notifications.md#notification-settings).

## Reactions

React to a message with an emoji instead of writing a reply.

1. Select **Add reaction** (the smiley) on the message.
2. Pick one of the quick reactions (👍 ❤️ 😂 🎉 👀 ✅ 🙏 🔥), or search the full picker, including custom emoji.

Reactions show under the message with a count. Yours are highlighted. Point at a reaction to see who reacted. Select a reaction to add yours, or select it again to take yours back. The **+** button next to them adds another.

When someone reacts to your message, it shows in your [Activity](staying-on-top.md#activity).

## Edit a message

1. Choose **Edit message** on one of your own messages.
2. Change the text. **Enter** saves, **Shift+Enter** adds a new line, **Esc** cancels. You can also use **Save** and **Cancel**.

Edited messages show "(edited)". You can edit only your own messages. Link previews are refreshed after an edit.

## Delete a message

1. Choose **Delete message** on one of your own messages.
2. Confirm with **Delete**.

The message is replaced by "This message was deleted." for everyone. This cannot be undone. You can delete only your own messages.

## Pin a message

Choose **Pin to conversation** to keep an important message easy to find. Pinned messages show "Pinned" above them and are listed in the conversation's **Pins** tab, with who pinned them. Anyone in the conversation can pin and unpin. To unpin, choose **Unpin from conversation**, or select **×** next to it in the **Pins** tab.

## Save for later

Choose **Save for later** to put a message in your personal **Later** list. Only you see your saved messages. See [Later](staying-on-top.md#later-saved-messages-and-reminders).

## Mark unread

Choose **Mark unread** to mark the conversation unread from that message on, so you remember to come back. Toight keeps it unread while you stay in the conversation; the next time you open it, it is marked read as usual.

## Copy a link to a message

Choose **Copy link**. Toight copies a web address that opens this message (a thread reply opens inside its thread) and says "Link copied." If copying is not possible, the notice shows the link so you can copy it by hand.

When someone opens the link, Toight asks them to sign in if needed, then opens the conversation and highlights the message. Only people who can see the conversation can open it. Otherwise they see: "That link could not be opened. It may point to something that was deleted or that you do not have access to."

## Forward a message

1. Choose **Forward** on a message.
2. Under **To**, pick a channel, direct message, or group message. Type in **Search channels and people** to filter.
3. Optionally add a **Note** (up to 400 characters).
4. Select **Forward**.

The forwarded message appears as a card with the original author, conversation, time, and text. Selecting the card opens the original. People who cannot see the original conversation see "Private message unavailable" instead of its text.

## Reminders

A reminder brings something back to your attention at a time you choose. Reminders are private to you and need a server that has them.

**Remind me about a message:**

1. Choose **Remind me about this** on a message.
2. Optionally write a **Note**.
3. Pick **In 20 minutes**, **In 1 hour**, **In 3 hours**, **Tomorrow at** 9:00, or **Next Monday at** 9:00, or set **Date and time** yourself.
4. Select **Remind me**.

**Remind me about anything:** open **Later** and select **New reminder**, or type a command:

| You type | You are reminded |
|----------|------------------|
| `/remind me call Sam in 20 minutes` | In 20 minutes. Units: seconds, minutes, hours, days, weeks (also `s`, `m`, `h`, `d`, `w`). |
| `/remind me to send the report at 15:00` | At 15:00 today, or tomorrow if 15:00 has passed. `3pm` and `3:30 pm` work too. |
| `/remind me stand-up notes tomorrow` | Tomorrow at 9:00. |
| `/remind me review tomorrow at 10:00` | Tomorrow at 10:00. |

A leading "to" is dropped from the reminder text.

**When a reminder is due:**

- A notice appears in Toight with **View** (open the message), **Done**, and **Dismiss**.
- **Later** shows a number on the rail or bottom bar.
- If notifications are on, you get one, even with Toight closed when push is set up.
- Reminders wait while you have paused notifications or are in quiet hours, and arrive afterwards.

**Manage reminders** in the **Reminders** section at the top of **Later**: **View**, **Done**, **Reschedule** (or **Remind again** for a finished one), and the trash button to delete.

Limits: a reminder must be in the future and within one year; a **Date and time** you enter in the dialog must be at least a minute away. Notes can be up to 1,000 characters. You can have up to 200 open reminders. If the message is deleted or you leave its conversation, the reminder keeps only your note.

## Messages from apps

A name with an **App** label belongs to an outside tool, such as a build server or a monitoring system, that your administrator connected. Its profile card says: "Posts from an outside tool. Replies are not sent back."

You can reply in a thread, react, and search its messages like any others, but the tool does not see them. A channel operator can remove the app from a channel; see [Remove an app](channel-admin.md#remove-an-app).
