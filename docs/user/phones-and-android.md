# Phones and the Android app

You can use Toight on a phone in three ways: in the phone's web browser, added to your home screen like an app, or (on Android) in the Toight app. All three show the same Toight with the [phone layout](finding-your-way.md#on-a-phone).

## Contents

- [In the browser](#in-the-browser)
- [Add Toight to your home screen](#add-toight-to-your-home-screen)
- [The Android app](#the-android-app)
  - [First start: the setup screen](#first-start-the-setup-screen)
  - [Notifications in the app](#notifications-in-the-app)
  - [Notification delivery](#notification-delivery)
  - [What is different in the app](#what-is-different-in-the-app)
- [Tips for small screens](#tips-for-small-screens)

## In the browser

Open your Toight address in your phone's browser and sign in. Everything works as on a computer, laid out for a small screen. Notifications work as described in [Notifications](notifications.md); some phone browsers deliver them only for sites added to the home screen.

## Add Toight to your home screen

Toight can be installed from the browser so it opens in its own window, without the browser's address bar, and gets its own icon.

- **Android (Chrome and most other browsers):** open the browser menu and choose **Install app** or **Add to Home screen**.
- **iPhone and iPad (Safari):** tap **Share**, then **Add to Home Screen**. On these devices, web notifications work only for sites added this way.
- **Computer (Chrome, Edge):** use the install button in the address bar or the browser menu.

The installed Toight opens even without a network, showing the "You are offline" bar, and connects as soon as the network is back. You still need a connection to read and send messages. The installed version works over a secure (`https://`) address only.

## The Android app

The Android app is Toight in an app of its own, with notifications that arrive while the app is closed. It runs on Android 8.0 and later. Your administrator provides the app and tells you how to install it; it is not set up for a particular server until you give it a configuration file.

### First start: the setup screen

The first time you open the app, it may show **Set up Toight** with "No config file yet." The configuration file tells the app your Toight address, for example `origin=https://chat.example.com`.

- If your administrator manages your phone, they may have put the file in place already. Select **Try again**.
- If they sent you the file (by email, chat, or download), select **Choose config file** and pick it.

If the file is not usable, the screen says why. The file never holds your password; you sign in on the normal Toight sign-in screen. Check **Stay signed in** so you stay signed in when Android closes the app in the background (if your server supports it; see [Stay signed in](getting-started.md#stay-signed-in)).

### Notifications in the app

1. Open your menu (your name) and select **Enable notifications**.
2. Allow notifications when Android asks.

Notifications appear in Android under the category **Messages and mentions**, which you can adjust in Android's settings for the app. Tapping a notification opens the message or thread. A reminder arrives as its own notification titled "Reminder".

Which messages notify you is set in Toight's [Notification settings](notifications.md#notification-settings). Your server holds back notifications for muted conversations and while you have paused them.

### Notification delivery

Only in the app, **Notification settings** has a **Notification delivery** section with two choices:

| Choice | How it works |
|--------|--------------|
| **Standard (Google push)** | The default. Uses Google Play services to deliver notifications. Nothing else to install. |
| **Private (UnifiedPush)** | Delivers through a UnifiedPush app you install yourself, such as ntfy. Nothing goes through Google. |

To switch, select the other choice. The app shows "Switching…" and then "Notifications on: …" with the choice in use. The choice is stored on this phone only.

- If your phone has no Google Play services, Standard is not available: "Standard is unavailable on this phone (it needs Google Play services). Choose Private instead."
- For Private you need a UnifiedPush app such as ntfy installed first. Without one, the app says "Private delivery needs a push app" and the setting shows "Private notifications need a UnifiedPush app such as ntfy. Install one, then choose Private again."
- With more than one UnifiedPush app installed, the app asks which one to use ("Deliver notifications with").
- If notifications are turned off for the app in Android settings, the setting shows "Notifications are turned off for this app in Android settings."
- If a switch fails, the error stays visible and the app does not quietly go back to the other choice: "Notifications could not be turned on with this choice. Try again, or pick the other one."

Some builds of the app come without Google support; they offer only Private.

### What is different in the app

- **Downloads are not available.** Selecting **Download** shows "Downloading files is not available in the app yet. Open Toight in a browser to download." Images still show in conversations.
- **Attaching files** opens the phone's file picker, and you can also take a photo with the camera.
- **Links to other websites** open in your browser, not inside the app.
- **Back** at the top level moves the app to the background instead of closing it.
- On some older phones whose built-in web component is out of date, chat works but notifications do not.

## Tips for small screens

- Use the **bottom bar** to switch between **Home**, **DMs**, **Activity**, **Later**, and **Search**.
- Tap a message for its actions; there is no hover toolbar.
- The **⋯** button in a conversation header holds **Invite people**, **Notifications…**, **Mute**, **Move to section…**, **Channel settings**, and **Leave**.
- Use **Catch up** (the phone version of Unreads) to work through new messages one conversation at a time. See [Catch up](staying-on-top.md#catch-up-on-a-phone).
- On the on-screen keyboard, **Enter** sends. See [Known limits](known-limits.md).
