# Channel admin and moderation

This page is for **channel operators**: the people who manage a channel. Group messages and direct messages have no operators and none of these tools.

## Contents

- [Who is an operator](#who-is-an-operator)
- [Make someone an operator](#make-someone-an-operator)
- [Remove or ban someone](#remove-or-ban-someone)
- [Remove an app](#remove-an-app)
- [See and lift bans](#see-and-lift-bans)
- [Channel settings](#channel-settings)
- [Rename a channel](#rename-a-channel)
- [Archive or unarchive a channel](#archive-or-unarchive-a-channel)
- [What operators cannot change](#what-operators-cannot-change)
- [Messages you may see](#messages-you-may-see)

## Who is an operator

- The person who creates a channel becomes its operator.
- Operators can make other members operators.
- Operators are marked **op** in the Members panel.
- On a server set up for Toight, operator status belongs to your account and stays when you leave and rejoin the channel or reconnect. It is lost if another operator removes it, or removes you from the channel while you are offline.

Being a channel operator gives no rights outside that channel. Your server's administrator is a separate role.

## Make someone an operator

1. Open the Members panel (select the member count in the header).
2. Select **⋯** (**Moderate *name***) next to the person.
3. Select **Make operator**. To take it away, select **Remove operator**.

This works only for people who are connected right now.

## Remove or ban someone

**Remove** takes a person out of the channel. They can join again unless the channel is private or they are banned. **Ban** stops them from joining again until the ban is lifted.

1. Open the moderation menu for the person, either:
   - **⋯** next to them in the Members panel, or
   - **Moderate…** in the menu of one of their messages.
2. Select **Remove *name* from channel** or **Ban *name***.
3. Optionally enter a **Reason**. It is shown to everyone in the channel.
4. For a ban, **Also remove them from the channel now** is checked by default. Uncheck it to ban without removing them right away.
5. Select **Remove** or **Ban**.

You can also type `/kick name` or `/kick name reason`.

Notes:

- On a server set up for Toight, you can remove people who are offline. That also takes away their operator status, and in a private channel they need a new invitation to come back.
- You cannot moderate yourself, and there is no moderation in group messages.

## Remove an app

An app (a name with an **App** label) is removed like a person: **Remove *name* from channel**, or `/kick name`. It then stays out: its posts to this channel are refused, and it does not rejoin by itself. Inviting it does not bring it back; ask your administrator.

## See and lift bans

1. Open **⋯** > **Channel settings**.
2. Select **Banned people**.
3. Select **Lift ban** next to a person.

If no one is banned, it says "No one is banned from this channel."

## Channel settings

Open **⋯** > **Channel settings**, or select the description line under the header. The dialog is titled "*#channel* settings".

- **Topic**: the short line under the channel name (up to 390 characters).
- **Description**: what the channel is for (up to 500 characters). It shows on one line under the header.
- **Save** stores your changes.

Everyone in the channel can open the dialog and read both. Only operators can change them; others see "Only channel operators can change these settings." The description needs the history service; without it, operators see "Descriptions need the history service, which is not available right now."

Operators also see **Banned people**, **Rename channel**, and **Archive channel** or **Unarchive channel**.

## Rename a channel

Renaming keeps everything: history, members, pins, bookmarks, and settings move to the new name, and links to the old name keep working for members.

1. Open **⋯** > **Channel settings** and select **Rename channel**.
2. Enter the **New name**. Spaces become dashes and the `#` is added for you.
3. Select **Rename** (or press **Enter**).

Or type `/rename new-name` (optionally followed by a reason).

Everyone in the channel sees a line such as "alice renamed #old to #new" and follows to the new name at once. See [Renamed channels](channels.md#renamed-channels) for what moves.

You cannot rename a group message or an archived channel (unarchive it first). Renaming depends on your server. Possible refusals:

| Message | Meaning |
|---------|---------|
| The name #… is already taken. Pick another name. | Another channel has that name. |
| That is not a valid channel name. Use letters, numbers, and dashes. | Choose a simpler name. |
| Only channel operators can rename this channel. | You are not an operator here. |
| Archived channels cannot be renamed. Unarchive it first. | Unarchive, then rename. |
| This server cannot rename channels. | Your server does not support renaming. |

## Archive or unarchive a channel

Archive a channel that is finished but whose history you want to keep. It becomes read-only for everyone; see [Archived channels](channels.md#archived-channels).

1. Open **⋯** > **Channel settings** and select **Archive channel**.
2. Read the confirmation: "Archive #channel? It becomes read-only for everyone: no new messages, reactions, edits, or uploads. History, search, and links keep working, and an operator can unarchive it."
3. Select **Archive**.

To unarchive, open the channel (from **Browse channels** > **Archived** if it left your sidebar) and select **Unarchive** in the banner, or **Unarchive channel** in Channel settings. Everyone can send messages again.

If the archive buttons are missing, your server does not support archiving.

## What operators cannot change

Toight has no controls to:

- make an existing channel private or public after it is created,
- let everyone change the topic,
- delete a channel,
- delete or edit other people's messages.

## Messages you may see

| Message | Meaning |
|---------|---------|
| You need to be a channel operator in #… to do that. | Only operators can do this. |
| You are not a member of #…. | Join the channel first. |
| #… is archived, so that is not possible there. | Unarchive it first. |
| This server cannot archive channels. | Your server does not support archiving. |
| Join the channel to see its bans. | Shown in **Banned people** when you are not in the channel. |
