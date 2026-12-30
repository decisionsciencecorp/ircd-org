# Slash commands

Type a command at the start of the message box and press **Enter**. Typing `/` shows the list of commands with a short description; keep typing to narrow it, and use **↑**, **↓**, and **Enter** or **Tab** to pick one.

A command is never sent as a message. If it cannot run, the reason shows above the message box and your text stays. To send a message that starts with a slash, type two slashes: `//shrug` sends "/shrug".

Commands also work in a thread's reply box; there they apply to the thread's conversation. Commands cannot be [scheduled](writing-messages.md#schedule-a-message-for-later).

## All commands

In the **Usage** column, `<…>` is required and `[…]` is optional.

| Command | Usage | What it does | Where |
|---------|-------|--------------|-------|
| `/away` | `/away [message]` | Set yourself away, with an optional away message. | Anywhere |
| `/active` | `/active` | Clear your away status. | Anywhere |
| `/me` | `/me <action>` | Send an action, like "/me waves", shown as "*yourname* waves". | Any conversation |
| `/dm` | `/dm <name> [message]` | Open a direct message with that person, and send the message if you give one. | Anywhere |
| `/msg` | `/msg <name> <message>` | Send a direct message without leaving the current conversation. | Anywhere |
| `/topic` | `/topic <text>` | Set the channel topic. | Channels |
| `/invite` | `/invite <name>` | Invite someone to this channel. | Channels |
| `/kick` | `/kick <name> [reason]` | Remove someone from this channel (operators). | Channels |
| `/rename` | `/rename <new-name> [reason]` | Rename this channel (operators). | Channels |
| `/leave` | `/leave` | Leave this conversation: leaves a channel or group message, closes a direct message. | Any conversation |
| `/mute` | `/mute` | Mute this conversation, or unmute it if it is muted. | Any conversation |
| `/dnd` | `/dnd [30m\|1h\|2h\|tomorrow\|quiet\|off]` | Pause notifications. With no choice, pauses for 1 hour. `tomorrow` pauses until 9:00 tomorrow, `quiet` turns on quiet hours (22:00–08:00), `off` resumes. | Anywhere |
| `/status` | `/status [emoji] [text]` or `/status clear` | Set your status with no end time, or clear it. With nothing after it, opens the **Set a status** dialog. | Anywhere |
| `/remind` | `/remind me <what> in 20 minutes`, `… at 15:00`, `… tomorrow` | Set a reminder for yourself. | Anywhere |

Names can be written with or without `@` (`/dm alice` or `/dm @alice`). Command names are not case-sensitive.

## Details

- `/mute`, `/dnd`, `/status`, and `/remind` need the history service. Without it they say "/*command* needs the history service, which is not available right now."
- `/topic`, `/invite`, `/kick`, and `/rename` work only in channels, not in direct or group messages: "/*command* only works in a channel."
- `/leave` in a group message asks first, like the **Leave** button, because someone has to add you again before you can rejoin.
- `/remind` accepts these forms:
  - `in <number> <unit>`, where the unit is seconds, minutes, hours, days, or weeks (also `s`, `m`, `h`, `d`, `w`, and forms such as `min`, `hrs`, `wk`);
  - `at 15:00`, `at 3pm`, or `at 3:30 pm` (today, or tomorrow if that time has passed);
  - `today at 15:00` or `tomorrow at 15:00`;
  - `tomorrow` (9:00 tomorrow).

  See [Reminders](working-with-messages.md#reminders).
- `/status` examples are in [Set a status](profile-and-status.md#set-a-status).

## Messages you may see

| Message | Meaning |
|---------|---------|
| Unknown command /*name*. Type / to see the commands. | There is no such command. |
| Type a command after /. Type // to send a message that starts with /. | You typed only `/`. |
| Usage: /… | Something is missing or extra. The usage line shows the right form. |
| Open a conversation first. | The command needs an open conversation. |
| "…" is not a valid nickname. | The name is not a valid account name. |
| Not connected. Try again once you are back online. | Toight is not connected right now. |
| Commands cannot be scheduled. Send them now instead. | You used the schedule button with a command. |
