# Channels

A channel is a shared conversation for a team, project, or topic. Channel names start with `#`, for example `#general`.

## Contents

- [Browse and join channels](#browse-and-join-channels)
- [Create a channel](#create-a-channel)
- [Private channels](#private-channels)
- [Invite people](#invite-people)
- [Accept an invitation](#accept-an-invitation)
- [Leave a channel](#leave-a-channel)
- [Topic and description](#topic-and-description)
- [Bookmarks](#bookmarks)
- [Members](#members)
- [The Files and Pins tabs](#the-files-and-pins-tabs)
- [Archived channels](#archived-channels)
- [Renamed channels](#renamed-channels)

## Browse and join channels

1. In the sidebar, next to **Channels**, select the search button (**Browse channels**).
2. Type in **Search channels** to filter by name or topic.
3. Each channel shows its member count and topic. Select **Join**, or **View** for a channel you are already in.

Private channels are not listed unless you are a member or have been invited. Archived channels are listed separately under **Archived**; see [Archived channels](#archived-channels).

## Create a channel

1. In the sidebar, next to **Channels**, select **+** (**Create a channel**).
2. Enter a **Name**, for example `plan-budget`. Spaces become dashes, and a leading `#` is added for you.
3. Check **Private (invite only)** if only invited people should be able to join.
4. Select **Create**.

You become the channel's first **operator**, which lets you manage it. See [Channel admin and moderation](channel-admin.md).

## Private channels

A private channel has a lock next to its name. People can join it only when they are a member or have been invited, and it does not appear in **Browse channels** for anyone else.

If you leave a private channel, you need a new invitation to get back in. If your connection drops, you stay a member and rejoin automatically.

## Invite people

1. Open the channel.
2. Select **Invite** in the header (on a phone: **⋯** > **Invite people**).
3. Enter the person's account name in **Nickname** and select **Invite**.

You can also type `/invite name` in the message box. If the person is online, they see an invitation bar (below). If they are offline, they see no invitation, but the channel is open to them: they can find it in **Browse channels** and join.

## Accept an invitation

When someone invites you, a bar appears in the conversation area: "*name* invited you to *#channel*". Select **Join** to join, or **Dismiss** to ignore it.

## Leave a channel

Select **Leave** in the header (on a phone: **⋯** > **Leave channel**), or type `/leave`. You can rejoin a public channel at any time from **Browse channels**. See [Private channels](#private-channels) for private ones.

## Topic and description

The **topic** is the short line under the channel name. The **description** is a longer note (up to 500 characters) about what the channel is for. It shows on one line under the header, and in full in **Channel settings**.

To change the topic:

- Select the topic under the channel name, edit it in **Edit topic**, and select **Save**, or
- type `/topic new topic text`, or
- open **⋯** > **Channel settings**, edit **Topic**, and select **Save**.

By default only channel operators can change the topic. If you can change it, the topic is clickable and an empty topic reads **Add a topic**. Only channel operators can change the description. Everyone in the channel sees both. See [Channel settings](channel-admin.md#channel-settings).

## Bookmarks

Bookmarks are links pinned to the bar under the conversation tabs, for example a project board or a shared document. They work in channels, direct messages, and group messages.

To add one:

1. Select **+ Bookmark**.
2. Enter the **Link**. If you leave out `https://`, it is added for you. Only web links (`http://` and `https://`) are accepted.
3. Optionally enter a **Title**. If you leave it empty, the site name is used.
4. Select **Add**.

Everyone in the conversation sees its bookmarks, oldest first. Selecting one opens it in a new tab. To remove one, select the **×** next to it. You can remove bookmarks you added; channel operators can remove any bookmark in their channel. A conversation holds up to 50 bookmarks.

## Members

Select the member count in the header (for example **12 members**) to show or hide the **Members** panel. On a phone it opens as its own page.

- People who are connected come first, operators before others. People who are members but not connected are listed under **Not connected**.
- Next to each person: whether they are active, away, or offline, their status, their away message, and a crescent moon if they have paused notifications.
- Select a person to open a direct message with them. Select their small picture to see their profile card.
- Channel operators see a **⋯** button next to everyone else. See [Channel admin and moderation](channel-admin.md).

## The Files and Pins tabs

Each conversation has three tabs under the header:

- **Messages**: the conversation itself.
- **Files**: every file shared in the conversation, with who shared it, its size, and when. See [Files](files-and-links.md#the-files-tab).
- **Pins**: messages pinned in the conversation, with who pinned them. Select one to jump to it; select **×** (**Unpin**) to unpin it. See [Pins](working-with-messages.md#pin-a-message).

The tabs need the history service.

## Archived channels

A channel operator can archive a channel that is no longer active. An archived channel:

- leaves your sidebar, and is listed under **Archived** in **Browse channels**, where you can still open it;
- shows "This channel is archived. It is read-only: history and search still work." instead of the message box;
- takes no new messages, thread replies, reactions, edits, deletions, pins, uploads, scheduled messages, or bookmark changes;
- keeps its history, search, message links, **Copy link**, **Forward** (to another conversation), and **Save for later**.

Operators see **Unarchive** in the banner. Archiving depends on your server; see [Archive a channel](channel-admin.md#archive-or-unarchive-a-channel).

## Renamed channels

When an operator renames a channel, everyone in it follows at once. Its messages, members, pins, bookmarks, your draft, your notification and mute settings, and its place in your sidebar sections all move to the new name. The channel shows a line such as "alice renamed #old to #new".

Links to messages under the old name keep working for members, and searching `in:#old` still finds the channel's messages. Scheduled messages still go out. See [Rename a channel](channel-admin.md#rename-a-channel).
