# Encrypted direct messages

In a one-to-one direct message you can turn on **end-to-end encryption**. New messages are then encrypted on your device before they leave it, and only your devices and the other person's devices can read them.

This is only available if your administrator turned it on. If you do not see an **Encryption** button in a direct message, it is off for your server.

## Contents

- [What encryption does and does not do](#what-encryption-does-and-does-not-do)
- [Turn it on for a conversation](#turn-it-on-for-a-conversation)
- [What the lock and the labels mean](#what-the-lock-and-the-labels-mean)
- [What works differently](#what-works-differently)
- [Check the security code](#check-the-security-code)
- [When someone's key changes](#when-someones-key-changes)
- [Use encryption on another device](#use-encryption-on-another-device)
- [Remove a device](#remove-a-device)
- [Reset encryption](#reset-encryption)
- [Signing out](#signing-out)
- [Turn it off](#turn-it-off)

## What encryption does and does not do

Toight shows this text when you open the encryption settings:

> Encrypted messages can be read only on your devices and the other person's devices. The server stores them but cannot read them. The server can still see who you message and when. If you lose all your devices, you lose your encrypted messages. Encryption protects against someone reading the server's data. It cannot protect you if the server's operator changes the app itself.

In more detail:

- **Protected:** the text of each encrypted message, and of each edit. It is stored on the server only in a form the server cannot read, so it is not in backups, search, or notifications in readable form.
- **Not protected:** who you message, when, how often, reactions, which message a reply or edit belongs to, your status and profile, and anything sent before encryption was turned on.
- **Not protected:** the app itself. Toight runs code that your server sends to your browser. Encryption protects against someone reading the server's data. It cannot protect people if the operator changes the client the server serves.
- **Not protected:** the other person. They can copy or screenshot what you send.
- **No backup.** Your keys live only on your devices. If you lose every device, nobody can recover your encrypted messages, not even your administrator.
- **Only one-to-one messages.** Channels and group messages are never encrypted.

## Turn it on for a conversation

1. Open the direct message.
2. Select **Not encrypted** in the header (on a phone it shows as a lock button).
3. Read the notes, then select **Turn on encryption**.

Both of you see a line in the conversation saying who turned it on. The button now says **Encrypted**, and the message box says "Encrypted message to *name*".

The other person must have signed in to Toight at least once since encryption was available, so that their device has keys. If they have not, Toight says "*name* has not set up encryption yet."

Your device sets up its own keys in the background the first time you sign in. There is nothing to type.

## What the lock and the labels mean

| You see | Meaning |
|---------|---------|
| A small lock next to the time | The message was encrypted. Only your devices and the other person's devices can read it. |
| **Not encrypted** next to a message | Encryption is on in this conversation, but this message was sent without it (for example from an ordinary chat app), so the server can read it. |
| 🔒 This message cannot be read on this device | The message is encrypted but not for this device: it was sent before this device was added, or after it was removed. Or it was damaged and failed its check. Hold the pointer over it to see why. |

Messages from before encryption was turned on are not marked. They were never encrypted.

## What works differently

While encryption is on in a conversation:

| Feature | In an encrypted conversation |
|---------|------------------------------|
| Sending, replies in threads, editing, deleting, reactions, pins, saving, unread | Work. Reactions and which message a reply belongs to are not encrypted. |
| Search | Encrypted messages are not found. The search panel says "Encrypted messages are not searched." |
| Link previews | None. |
| Notifications | Show who sent the message, never the text. |
| Attaching files | Not available: "Files cannot be sent encrypted yet." |
| Forwarding | Encrypted messages cannot be forwarded, and you cannot forward other messages into the conversation. |
| Scheduled messages | Not available. |
| Drafts | Kept on this device only. |
| Very long messages | Up to about 4,000 characters. Longer ones are refused: "This message is too long to send encrypted. Split it up." |
| Reminders | Work. The reminder's own note is not encrypted. |

## Check the security code

Open the **Encrypted** button in the conversation. Under **Security code** you see 12 digits. The other person sees the same digits on their screen. Compare them in person or on a call. If they match, nobody is interfering, and you can select **Mark as verified**.

## When someone's key changes

If the other person resets encryption, loses all their devices, or someone interferes with the server, Toight shows "*name*'s security key changed" above the message box and stops sending in that conversation.

Ask them, in person or on a call, whether they reset their encryption. If they did, select **Review and continue**, then **Continue with the new key**. The security code changes too; compare it again if you like.

## Use encryption on another device

Each device has its own keys. A new device (another browser, your phone) can read only messages sent after it was added.

On the new device:

1. Sign in, then open your menu and select **Encryption and devices**.
2. Select **Link this device**. A 6-digit code appears.

On a device you already use:

1. Open your menu and select **Encryption and devices**.
2. Under **Devices asking to be linked**, check that the code is the same as on the new device.
3. Select **The codes match. Approve**.

The new device is ready a few seconds later. Requests expire after 10 minutes. If the codes do not match, do not approve: someone else may be asking.

## Remove a device

In **Encryption and devices**, select **Remove** next to the device. It stops getting new encrypted messages. Messages it already has stay on it. If the device may be in someone else's hands, also [reset encryption](#reset-encryption) and ask your administrator to end its sign-in.

## Reset encryption

Use this when you have lost every other device, or something looks wrong. In **Encryption and devices**, select **Reset encryption**.

- Your account gets a new security key, with this device only.
- Your other devices stop working for encrypted messages until you link them again.
- Everyone you talk to sees that your key changed.
- Encrypted messages you cannot read now stay unreadable.

## Signing out

When you sign out, Toight asks what to do with this device's keys:

- **Keep keys and sign out:** the next time you sign in here, you can still read your encrypted messages. Keys are kept per account, so someone else signing in on this browser cannot use them.
- **Remove keys and sign out:** use this on a shared computer. If you have no other device, you lose your encrypted messages.

## Turn it off

Open the **Encrypted** button and select **Turn off encryption**. Both of you see a line saying who turned it off. New messages can then be read by the server. Messages already sent stay encrypted.
