# Getting started

## Contents

- [What you need](#what-you-need)
- [Sign in](#sign-in)
- [Stay signed in](#stay-signed-in)
- [What you see after signing in](#what-you-see-after-signing-in)
- [Connection messages](#connection-messages)
- [Using Toight in more than one place](#using-toight-in-more-than-one-place)
- [Sign out](#sign-out)
- [Next steps](#next-steps)

## What you need

- The web address of your team's Toight, for example `https://chat.example.com`. Your administrator gives you this.
- An **account name** and **password**. Your administrator creates accounts; Toight has no sign-up page and no "forgot password" link.
- A current web browser, or the [Android app](phones-and-android.md#the-android-app).

Your account name is also the name other people see and use to mention you, for example `@alice`. You can add a friendlier display name later (see [Profile, status, and presence](profile-and-status.md)).

## Sign in

1. Open your Toight address.
2. Enter your **Account** and **Password**.
3. Optionally check **Stay signed in** (see below).
4. Select **Sign in**.

While Toight connects you see "Signing in…". If something goes wrong, the sign-in screen says what happened:

| Message | What to do |
|---------|------------|
| Sign-in failed. Check your account name and password. | Check both and try again. Ask your administrator if you have forgotten your password. |
| Could not reach the chat server. Try again in a moment. | The server is down or your network is offline. Try again later. |
| Sign-in timed out. Try again in a moment. | Try again. |
| This page is not using an encrypted connection, so sign-in was blocked to keep your password private. | Use the `https://` address. Tell your administrator if that is the address you used. |
| Your saved sign-in has ended. Sign in again. | Your saved sign-in expired or was revoked. Sign in with your password. |

## Stay signed in

**Stay signed in** keeps you signed in on this device after you close the browser or restart it. Without it, you stay signed in while the tab is open, including after a reload, until you close the tab or the browser.

- This works only if your administrator has set up saved sign-in. Without it, reloading the page always returns you to the sign-in screen, whether or not you checked the box.
- Toight never stores your password on the device. It stores a sign-in key that the server can cancel, and **Sign out** cancels it.
- On a shared or public computer, leave **Stay signed in** unchecked and sign out when you are done.

## What you see after signing in

You land in the main window. On a computer it has:

- a narrow **rail** on the far left (**Home**, **DMs**, **Activity**, **Later**),
- the **sidebar** with your channels and direct messages,
- the open **conversation** in the middle,
- the **Members** panel on the right.

You are joined to any channels your administrator chose for everyone, and to channels you were in last time. If you are not in any conversation yet, you see "Join a channel or start a direct message."

On a phone the layout is different. See [Finding your way around](finding-your-way.md).

## Connection messages

A bar at the top of the window tells you when Toight is not connected:

| Message | Meaning |
|---------|---------|
| You are offline. Chat reconnects when your connection is back. | Your device has no network. Toight reconnects by itself when it returns. |
| Connection lost. Reconnecting in about N s… | Toight lost the connection and will try again shortly. It waits a little longer after each failed try, up to about 30 seconds. |
| Reconnecting… | Toight is connecting again right now. |
| History, threads, search, and files are unavailable right now. Chat still works. | The history service is down. You can still send and read new messages. Toight retries every 30 seconds. |

While you are not connected, messages you send show "Not delivered". Toight warns you before you close or reload the page if a message has not gone out yet.

## Using Toight in more than one place

Your account can be connected from one place at a time. When you sign in on a second device or browser, the first one is disconnected and shows a reconnecting message, and then reconnects on its own, which disconnects the second one. If you see repeated "Connection lost" bars, check whether Toight is open somewhere else (another tab, another computer, your phone) and close it.

A scheduled message you set up earlier also connects briefly as you when it is sent, so you may see a short reconnect at that moment. See [Scheduled messages](writing-messages.md#schedule-a-message-for-later).

## Sign out

1. Select your name at the bottom of the sidebar to open your menu.
2. Select **Sign out**.

Signing out ends your saved sign-in on this device and stops notifications to it. Drafts the server already has stay on the server, so you see them on your other devices; see [Drafts](writing-messages.md#drafts).

## Next steps

- [Finding your way around](finding-your-way.md)
- [Channels](channels.md)
- [Turn on notifications](notifications.md#turn-notifications-on)
