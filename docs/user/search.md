# Search

Search finds messages in every conversation you can see. It needs the history service.

## Contents

- [Run a search](#run-a-search)
- [How words are matched](#how-words-are-matched)
- [Filters](#filters)
- [Examples](#examples)
- [Results](#results)
- [Search errors](#search-errors)

## Run a search

- **On a computer:** select the **Search messages** box at the top of the window, type, and press **Enter**.
- **On a phone:** select **Search** in the bottom bar, or the search button in a conversation or list, then type and press **Enter**.

When you select the box, a **Narrow your search** list of filters appears. Selecting one adds it to the box. **Esc** closes the list (on a phone it also closes search). The **×** button closes search.

## How words are matched

- A message must contain **every** word you type, in any order.
- Words match whole words, ignoring capitals and accents. `plan` finds "Plan" but not "planning".
- Put words in double quotes to find them together as a phrase: `"budget review"`.
- Deleted messages are never found.

## Filters

Add any of these to your search. You can combine several filters, with or without words. A search made only of filters works too.

| Filter | Finds messages | Example |
|--------|----------------|---------|
| `in:#channel` | in that channel | `in:#design` |
| `in:@person` | in your direct messages with that person | `in:@sam` |
| `from:@person` | sent by that person (`from:person` works too) | `from:@alice` |
| `on:YYYY-MM-DD` | sent on that day | `on:2026-03-14` |
| `before:YYYY-MM-DD` | sent before that day | `before:2026-01-01` |
| `after:YYYY-MM-DD` | sent after that day | `after:2025-12-31` |
| `has:file` | with an attached file | `has:file` |
| `has:link` | with a web link in the text (a file's own download link does not count) | `has:link` |
| `has:pin` | that are pinned | `has:pin` |
| `has:reaction` | with at least one reaction | `has:reaction` |

Notes:

- Dates are whole days in UTC (Coordinated Universal Time), not your local time zone. A message sent late in the evening in the Americas, for example, may count as the next day.
- `before:` and `after:` do not include the day you name.
- If you repeat `in:` or `from:`, the last one counts. Repeated dates and `has:` filters must all hold.
- Filter names are not case-sensitive.

## Examples

| Search | Finds |
|--------|-------|
| `invoice from:@alice` | Messages from Alice containing "invoice". |
| `"release notes" in:#eng after:2026-05-31` | Messages in #eng containing the phrase "release notes", sent in June 2026 or later. |
| `has:pin has:reaction` | Pinned messages that also have a reaction. |
| `in:@sam has:file` | Files in your direct messages with Sam. |

## Results

Encrypted direct messages are never searched; the results say "Encrypted messages are not searched." when encryption is available. See [Encrypted direct messages](encrypted-messages.md).

Results are newest first. Each shows the author, the conversation, the time, and the text with your words highlighted. A thread reply is marked "(thread reply)". The top line says how many results there are (for example "25+ results for …"). Select **Load more** at the bottom for more.

Select a result to open it. Toight opens the conversation, scrolls to the message, and highlights it; a thread reply opens in its thread. If the message is far back, a bar says "You are viewing older messages." with **Jump to latest**. On a phone, Back returns to your results.

## Search errors

| Message | Meaning |
|---------|---------|
| No results for "…". | Nothing matched. Try fewer words or filters. |
| has:image is not a search filter. Use has:file, has:link, has:pin, has:reaction. | Only those four `has:` filters exist. |
| Other errors, such as a bad date | Shown plainly above the results. Dates must be written `YYYY-MM-DD`. |

A search can be up to 1,024 bytes long (about 1,000 letters).
