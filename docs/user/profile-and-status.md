# Profile, status, and presence

## Contents

- [Edit your profile](#edit-your-profile)
- [Display names and account names](#display-names-and-account-names)
- [Set a status](#set-a-status)
- [Away](#away)
- [Presence: active, away, offline](#presence-active-away-offline)
- [Profile cards](#profile-cards)

Profiles and statuses need the history service. Without it, people show by their account name with a colored initial, and only [Away](#away) is available.

## Edit your profile

1. Open your menu (your name at the bottom of the sidebar) and select **Edit profile**.
2. Fill in what you like:

   | Field | Limit |
   |-------|-------|
   | Photo: **Upload photo** / **Remove photo** | PNG, JPEG, or WebP, up to 2 MB |
   | **Display name** | 64 characters |
   | **Title** | 80 characters, for example your role |
   | **Bio** | 280 characters |
   | **Time zone** | Pick from the list |

3. Select **Save**. A new photo is previewed right away and uploaded when you save.

Without a photo, a colored circle with your initial is shown. Your time zone lets others see your local time on your profile card.

## Display names and account names

Your **account name** is fixed; your administrator chose it. It is what people type to mention you (`@alice`) and what search filters use (`from:@alice`).

Your **display name** is optional. When you set one, it is shown instead of your account name on your messages, in member lists, in the direct message list and title, and next to your own name. Point at a display name to see the account name.

## Set a status

A status is a short note with an emoji, such as "🌴 On vacation until Monday".

1. Open your menu and select **Set a status** (or **Update your status** if you have one).
2. Select the emoji button to pick an emoji (custom emoji included). Select **×** next to it to remove it.
3. Type your status in "What's your status?" (up to 120 characters).
4. Under **Clear after**, pick **30 minutes**, **1 hour**, **4 hours**, **Today**, or **Don't clear**. When you edit an existing status, **Keep current** keeps its current end time.
5. Optionally check **Also show me as away**.
6. Select **Save**.

To remove it, open the same dialog and select **Clear status**. Clearing a status also ends the away state it set.

Your status shows as its emoji next to your name on messages, in member lists, and in the direct message list (a speech bubble if you set text without an emoji). Point at it to read the text and when it ends. Expired statuses disappear by themselves.

Commands:

| Command | Effect |
|---------|--------|
| `/status` | Opens the **Set a status** dialog. |
| `/status 🌴 On vacation` | Sets that emoji and text, with no end time. |
| `/status :calendar: In a meeting` | Uses an emoji by its name; custom emoji names work too. |
| `/status In a meeting` | Text only. |
| `/status clear` | Clears your status. |

## Away

Away tells people you are not at your desk.

- **Set:** open your menu, optionally type an **Away message (optional)** in the **Status** box, and select **Set yourself away**. Or type `/away` or `/away Back at 3`.
- **Clear:** open your menu and select **Set yourself active**, or type `/active`.

While you are away, your name has an away dot and your away message shows under your name. People who open a direct message with you see your away message in the header.

## Presence: active, away, offline

The dot next to a person's name shows:

| Dot | Meaning |
|-----|---------|
| Active | Connected to Toight. |
| Away | Connected, but set as away. |
| Offline | Not connected. In channel member lists, these people are under **Not connected**. |

A crescent moon next to a name means the person has paused notifications. Toight does not detect idleness on its own; people are away only when they set it.

## Profile cards

Select a person's name or picture on a message, or their small picture in the Members panel, to open their profile card. It shows:

- their display name and `@account name`, and their title,
- **Active**, **Away**, **Offline**, or **Notifications paused**,
- their status and when it ends,
- their local time and time zone, if they set one,
- their bio,
- a **Message** button to start a direct message.

Your own card has **Edit profile** and **Set a status** instead of **Message**.
