# Troubleshooting and FAQ

## Contents

- [Signing in](#signing-in)
- [Connection](#connection)
- [Missing features](#missing-features)
- [Notifications](#notifications)
- [Messages](#messages)
- [Files](#files)
- [Frequently asked questions](#frequently-asked-questions)
- [Getting help](#getting-help)

## Signing in

**"Sign-in failed. Check your account name and password."**
Check both, including capital letters in the password. Toight has no password reset; ask your administrator.

**I checked Stay signed in, but I have to sign in again after every reload.**
Saved sign-in is not set up on your server. See [Stay signed in](getting-started.md#stay-signed-in).

**"Your saved sign-in has ended. Sign in again."**
Saved sign-ins expire after a time your server decides, and signing out ends the one on that device. Sign in again with your password.

**"This page is not using an encrypted connection…"**
Use the `https://` address of your Toight.

**"The nickname … is already in use. Sign out other sessions and try again."**
Your account is still connected somewhere else, or a previous connection has not timed out yet. Close Toight on your other devices and try again in a minute.

## Connection

**The bar keeps saying "Connection lost. Reconnecting…".**
- Check your network. "You are offline" means your device has no connection.
- Check whether Toight is open somewhere else: another tab, another computer, the phone app. Your account can be connected from one place at a time, and two places keep disconnecting each other. See [Using Toight in more than one place](getting-started.md#using-toight-in-more-than-one-place).
- A brief reconnect right when one of your [scheduled messages](writing-messages.md#schedule-a-message-for-later) goes out is normal.

**"History, threads, search, and files are unavailable right now. Chat still works."**
The history service is down. You can still send and read new messages. Toight checks again every 30 seconds; tell your administrator if it lasts.

## Missing features

**I don't see Activity, Later, Unreads, Threads, search, or the Files and Pins tabs.**
Your server does not have the history service, or it is down. See [Features that depend on your server](README.md#features-that-depend-on-your-server).

**There is no clock button next to Send.**
Scheduled sending is not set up on your server.

**"That needs the history service, which is not available right now."**
The action needs the history service, which is down or not set up.

**"Threads need a newer version of the history service." or "Message previews need a newer history service."**
Your server's history service is older than this version of Toight. Tell your administrator.

**I can't change the topic, description, or channel settings.**
Only channel operators can. See [Channel admin](channel-admin.md).

## Notifications

**I don't get notifications.**
1. Open your menu. If **Enable notifications** is there, select it and allow notifications.
2. Check that you have not [paused notifications](notifications.md#pause-notifications) and are not in [quiet hours](notifications.md#quiet-hours). A crescent moon next to your name means you are paused.
3. Check that the conversation is not muted (a crossed-out bell in the sidebar).
4. Check [Notification settings](notifications.md#notification-settings): with **Direct messages and mentions**, ordinary channel messages do not notify you.
5. If notifications arrive only while Toight is open, your server does not have push set up.
6. Check your browser's or phone's notification settings for your Toight address or app.

**"Notifications are blocked for this site in your browser settings."**
You blocked notifications earlier. Allow them for your Toight address in the browser's site settings and reload the page.

**"Too many devices get notifications. Sign out on one you no longer use."**
Sign out of Toight on an old browser or device; signing out stops its notifications.

**Notifications only say "Mentioned you" or "Sent you a message".**
Your administrator has not turned on message text in push notifications.

**Android app: notifications stopped after I changed Notification delivery.**
Open **Notification settings** and read the message under **Notification delivery**. See [Notification delivery](phones-and-android.md#notification-delivery).

## Messages

**My message shows "Not delivered".**
You were disconnected when you sent it. Wait until the connection bar is gone and send it again.

**"This message is … over the limit of …"**
The message is too long. Shorten it, or split it into several messages.

**My message with several lines arrived as separate messages.**
Your server does not support sending several lines as one message.

**I typed a command and nothing was sent.**
Text that starts with `/` is a command. To send it as a message, start with `//`. See [Slash commands](slash-commands.md).

**I can't edit or delete someone else's message.**
You can only edit and delete your own messages. Channel operators cannot change other people's messages either.

**I can't post in a channel; there is a banner instead of the message box.**
The channel is archived and read-only. See [Archived channels](channels.md#archived-channels).

**"🔒 This message cannot be read on this device".**
The message is encrypted, and this device was added after it was sent (or was removed, or the message was damaged). Old encrypted messages are never copied to a new device. See [Encrypted direct messages](encrypted-messages.md).

**"*name*'s security key changed".**
They reset encryption or lost their devices, or someone is interfering. Ask them in person or on a call, then select **Review and continue**. See [When someone's key changes](encrypted-messages.md#when-someones-key-changes).

**"Encryption is not set up on this device yet…".**
Your account already uses encryption on another device. Link this one from **Encryption and devices**. See [Use encryption on another device](encrypted-messages.md#use-encryption-on-another-device).

**A link to a message says "That link could not be opened…".**
The message was deleted, or it is in a conversation you are not in.

**"Could not copy the link."**
Your browser did not allow copying. The notice shows the link; copy it by hand.

## Files

**My upload failed with "too large".**
Your administrator sets the largest upload (20 MB unless they changed it).

**I can't download a file in the Android app.**
Downloads are not available in the app yet. Open Toight in a browser to download.

**I can't drop or attach files.**
Files need the history service, and you cannot upload into an archived channel.

## Frequently asked questions

**Can I change my account name?**
No. Ask your administrator. You can set a [display name](profile-and-status.md#display-names-and-account-names) instead.

**Can I create an account for a colleague?**
No. Accounts are created by your administrator.

**Who can see a private channel?**
Only its members and people who were invited. It does not appear in **Browse channels** for anyone else.

**Who can read my direct messages?**
The people in the conversation. Like any server, your Toight server stores them, so its administrators can technically access them. Ask your administrator about your organization's policy.

**Does Toight show when I'm idle?**
No. You are shown as away only when you set it yourself. See [Away](profile-and-status.md#away).

**Is there an iPhone app?**
No. Use Safari and add Toight to your Home Screen. See [Phones and the Android app](phones-and-android.md#add-toight-to-your-home-screen).

**Does `@here` notify only people who are online?**
Not yet. It notifies everyone in the channel, like `@channel`.

**Can I see who read my message?**
No. Toight has no read receipts.

**Can I delete a channel?**
No. An operator can [archive](channel-admin.md#archive-or-unarchive-a-channel) it instead.

**How far back does history go?**
That depends on your server. Scroll up, or use [Search](search.md).

## Getting help

Toight is run by your own organization. For accounts, passwords, missing features, or anything this guide does not answer, contact your Toight administrator.
