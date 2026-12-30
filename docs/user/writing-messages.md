# Writing messages

## Contents

- [Send a message](#send-a-message)
- [Line breaks and long messages](#line-breaks-and-long-messages)
- [Formatting](#formatting)
- [Links](#links)
- [Emoji](#emoji)
- [Custom emoji](#custom-emoji)
- [Mention people](#mention-people)
- [Mention everyone](#mention-everyone)
- [Actions with /me](#actions-with-me)
- [Slash commands](#slash-commands)
- [Typing indicator](#typing-indicator)
- [Drafts](#drafts)
- [Schedule a message for later](#schedule-a-message-for-later)
- [When a message does not go out](#when-a-message-does-not-go-out)

## Send a message

Type in the box at the bottom of the conversation (it reads "Message #channel" or "Message *name*") and press **Enter**, or select **Send**.

To reply inside a thread instead, see [Threads](working-with-messages.md#threads).

## Line breaks and long messages

- **Shift+Enter** starts a new line without sending.
- A message with several lines or paragraphs is sent and shown as one message, blank lines included, as long as your server supports it. On a server without that support, each line is sent as its own message.
- A very long message has a limit (16,384 bytes and 200 lines unless your server is set differently). If you go over, the text stays in the box with a note such as "This message is 120 characters over the limit of 16,384. Shorten it to send it."

On a phone's on-screen keyboard, **Enter** sends. See [Known limits](known-limits.md).

## Formatting

Select text and use the buttons above the message box, or a keyboard shortcut, or type the marks yourself. With no text selected, a button inserts the marks around the word `text`, selected so you can type over it.

| Button | Shortcut | Type this | Result |
|--------|----------|-----------|--------|
| **B** (Bold) | **Ctrl+B** | `*bold*` or `**bold**` | **bold** |
| **I** (Italic) | **Ctrl+I** | `_italic_` | *italic* |
| **S** (Strikethrough) | **Ctrl+Shift+X** | `~struck~` | ~~struck~~ |
| **</>** (Code) | **Ctrl+E** | `` `code` `` | `code` |
| **>** (Quote) | **Ctrl+Shift+9** | `> quoted line` at the start of a line | a quote block |

On a Mac, use **⌘** instead of **Ctrl**.

More you can type:

- A code block: a line with three backticks (```` ``` ````), your lines, then another line with three backticks. Selecting several lines and pressing **Ctrl+E** (or **</>**) does this for you.
- A bulleted list: start lines with `- `.
- A numbered list: start lines with `1. `, `2. `, and so on.

Notes:

- Underscores inside a word, as in `snake_case_name`, do not turn into italics.
- Nothing is formatted inside code.
- **Quote** adds `> ` to the start of every selected line (or the line you are on).

## Links

Web addresses starting with `http://` or `https://` become clickable links. Up to three links in a message can get a preview card; see [Link previews](files-and-links.md#link-previews).

## Emoji

There are three ways to add an emoji:

- Select **😊** (**Insert emoji**) above the message box. The picker has a **Search emoji** box, tabs for **Recently used**, **Smileys**, **People**, **Nature**, **Food**, **Activity**, **Travel**, **Objects**, **Symbols**, **Flags**, and **Custom**, and can be used with the arrow keys and **Enter**.
- Type `:` followed by at least two letters of an emoji name, such as `:thu`, and pick from the suggestions with **↑**, **↓**, and **Enter** or **Tab**.
- Use your device's own emoji keyboard.

A typed name like `:thumbsup:` that you do not pick from the suggestions stays as text; only custom emoji names turn into pictures by themselves.

## Custom emoji

Your team can add its own emoji pictures (this needs the history service).

1. Open the emoji picker and select the **Custom** tab.
2. Enter a name (2 to 32 characters: lowercase letters, digits, `_` and `-`).
3. Choose an image: PNG, JPEG, GIF, or WebP, 256 KB or smaller.
4. Select **Add**.

Everyone can then use it as `:name:` in messages, reactions, and statuses. Under **Your custom emoji** you can delete the ones you added.

## Mention people

Type `@` and the start of a name. A list of matching people in the conversation appears; pick one with **↑**, **↓**, and **Enter** or **Tab**, or keep typing. **Esc** closes the list.

- Mentions are highlighted in the message. A message that mentions you is highlighted more strongly, and the mention notifies you (see [Notifications](notifications.md)).
- If your administrator set up groups (such as `@oncall`), they appear in the list with a description. Mentioning a group notifies its members who can see the conversation.

## Mention everyone

In a channel, the list also offers:

| Mention | Who it notifies |
|---------|-----------------|
| `@channel` | Everyone in the channel. |
| `@everyone` | Everyone in the channel. |
| `@here` | Everyone in the channel. (Toight does not yet limit `@here` to people who are active.) |

In a large channel (20 or more members, unless your administrator changed the number), sending `@channel` or `@everyone` asks first: "@channel will notify N people in #channel. Send anyway?"

## Actions with /me

`/me waves` shows as "*yourname* waves". Use it for actions or reactions in the third person.

## Slash commands

A message that starts with `/` is a command, not a message. Type `/` to see the list. To send a message that really starts with a slash, start it with two: `//shrug` sends `/shrug`. All commands are listed in [Slash commands](slash-commands.md).

## Typing indicator

While someone types, a line above the message box says "*name* is typing...", "*name* and *name* are typing...", or "Several people are typing...". Others see the same about you while you type. Threads have their own typing line.

## Drafts

Anything you type and do not send is kept as a draft, separately for each conversation and each thread.

- Switch away and back, or reload the page, and your text is still there.
- With the history service, drafts are saved to your account, so they follow you to your other devices.
- A pencil next to a conversation in the sidebar means it has a draft.
- **Drafts & sent** in the sidebar lists all your drafts. See [Drafts & sent](staying-on-top.md#drafts--sent).
- Sending the message, or deleting all the text, removes the draft.

## Schedule a message for later

If your server has scheduled sending, a clock button (**Schedule for later**) sits next to **Send**. In a thread it is **Schedule reply for later**.

1. Type your message.
2. Select the clock button.
3. Pick **In 1 hour**, **Tomorrow at** 9:00, or **Monday at** 9:00 (the Monday choice is left out when tomorrow is Monday), or set **Date and time** yourself. Times are in your device's time zone and shown in its time format.
4. Select **Schedule**.

The message box clears and a notice says when it will be sent. The server sends it at that time, even if Toight is closed on all your devices.

- Slash commands cannot be scheduled.
- You can have up to 50 scheduled messages waiting at a time.
- To see, edit, send now, or cancel scheduled messages, open **Drafts & sent** > **Scheduled**. See [Scheduled messages](staying-on-top.md#scheduled).

## When a message does not go out

- "Sending…" next to a message means it is on its way.
- "Not delivered" means it did not reach the server, usually because you were disconnected. Check the connection bar at the top, and send it again once you are back online.
- "Not connected. Your message was not sent." means Toight was offline when you pressed **Enter**.
