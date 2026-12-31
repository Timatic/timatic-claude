---
description: Book the user's working hours in Timatic for a day, several days or a week. Starts from the Timatic suggestions, explains the gaps with the calendar, sent mail, chat and git commits, and asks about what stays unexplained. Use whenever the user wants to write, book, fill in, complete or check their hours or time sheet ("book my hours", "schrijf mijn uren", "uren boeken", "uren invullen", "which hours am I missing", "wat heb ik die dag gedaan"), also without mentioning Timatic. Not for reports of hours to clients, exports or budgets.
argument-hint: "[date | from..to | today | yesterday | last week]"
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/timatic.mjs" booking-rules), mcp__plugin_timatic_timatic__endpoints, mcp__plugin_timatic_timatic__get
---

Build a complete, honest day in Timatic. Entries go on to other systems and later to invoices, so a wrong one can be seen before it is corrected. Finish the whole day in your head before the first post.

Asking for the hours to be written is a request to book. A question such as "which hours am I missing?" or "what did I do that day?" is not: answer it and book nothing.

Talk to the user in their own language, and write descriptions in the language of their earlier entries. Without a date, take the working days since the last booked day, up to today, and say which days those are.

## 1. Personal rules

Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/timatic.mjs" booking-rules`. It prints the user's own rules, or the path where they belong. Where they differ from this skill, the rules win.

No rules yet: ask once, with AskUserQuestion, for the working hours and lunch, whether time nobody can explain must go on a specific ticket (such as one a ticket system or Tempo needs during a move to Timatic), and whether private chat messages may be searched. Save the answers at that path as a short Markdown list. When the user corrects you later in a way that also holds next time, add it there and say so. Never save it in a repository.

## 2. Collect

Load the tools you need in one ToolSearch call. Fetch per day, and go beyond this list only for a specific gap:

| Source | Call |
|---|---|
| Existing entries | `GET /entries?filter[userId]={id}&filter[startedAt][gte]=…&filter[startedAt][lte]=…&sort=startedAt&page[size]=100`. `endpoints` names the user id. `filter[date]` does not exist here. |
| Suggestions | `GET /entry-suggestions?filter[date][gte]={day}&filter[date][lte]={day}&include=activities,ticket&page[size]=100` |
| Events | `GET /events?filter[endedAt][gte]=…&filter[endedAt][lte]=…&page[size]=100&fields[events]=sourceId,endedAt,title`: what each source delivered, for step 8 |
| Commits | The user's own commits in each tracked repository, with the `git log` below |
| Calendar | The events of the day, when a calendar is connected |
| Mail | What the user sent that day, when mail is connected. A thread comes back whole: only their own messages of that day count. |
| Chat | What the user wrote that day, when chat is connected, oldest first. Follow the pages to the end. Private messages only when the rules allow it. |

**Commits.** `projects.json`, next to the booking rules, says what is tracked: a folder, which can be a repository or hold several one level down, or `git:host/owner/repo`, of which you look up the clone. Leave out what has `"tracked": false`. Per repository, with the address from `git -C {repository} config user.email`:

```bash
git -C {repository} log --branches --remotes HEAD --source --no-merges --author={email} --since="{day} 00:00" --invert-grep -i -E --grep='^Claude$' --grep='^Co-authored-by:.*<noreply@anthropic\.com>' --date=format-local:'%Y-%m-%d %H:%M' --format='%ad %S %s' | grep '^{day}'
```

The `--grep` options leave out the commits Claude made, which carry a line `Claude` or a `Co-authored-by` trailer of `noreply@anthropic.com`: an agent commits while the user sleeps or does something else, so they say nothing about the user, and Timatic does not store them either. It has no `--until`, because a rebase moves the date git filters on. The same time and subject on two branches is one rebased commit: count it once. Name a tracked repository whose clone you cannot find in the report.

**Time zones.** Timatic speaks UTC, and so do some mail tools; the `git log` above prints local time. Convert everything to local time before comparing, and back to UTC when posting. Mind daylight saving time.

A source that is not connected or fails turns real work into unexplained time. Carry on without it, and name it when you ask about the gaps.

Mail and chat contain passwords, licence keys and personal matters. Never repeat those, not in a description, a question or a report.

## 3. Build the day

Existing entries are fixed: never book over them. Fill the rest, in this order of trust:

1. **Suggestions.** Start here. Judge each *activity*, not the suggestion as a whole: one suggestion can bundle a meeting with evening browsing.
2. **Calendar.** Meetings with other people, when not declined. The live calendar beats a calendar activity in a suggestion, because a moved meeting can stay behind in Timatic at its old time. A meeting keeps its time, also when there are prompts or messages during it: people steer Claude from a meeting. Only a cancelled one drops out, and that often happens in chat: when the user never answered the invitation or has traces of other work during it, look at the messages they received around its start.
3. **Mail, chat and commits.** They fill what Timatic missed. They also overrule a weak activity: an open browser tab or a created branch says less than messages about something else.

What is left is untraced time. People often plan their work for a day: a block in the calendar, a day in a planning tool, or a fixed day in the rules. That planned work is the likeliest answer for untraced time; without a plan, the other work of that day is.

- **Up to 30 minutes:** the block before it runs on. No question, for the ease of the user.
- **Longer:** a gap. Billing it to a client without asking is not fair, so the user decides whether it was internal work or work for the customer. Propose internal time: `isInternal: true` without a ticket, or the ticket for unexplained time when the rules name one. Always offer the work planned for that time or day as the other option; without a plan, the task worked on before the gap.

Gaps exist only between the first and the last work of the day that a source or an existing entry shows, and only within the working hours of a working day. Never pad the start or the end of a day to reach those hours: without a trace, nothing says the user was working. A working day without any trace stays empty; name it in the report. No gaps on leave, sick days or holidays: if there are traces of work on such a day, ask what to book. Look for gaps after rounding to quarters. Keep the lunch from the rules free where there is no trace of work. If that whole period is filled with work, do not cut into it; mention it in the report.

**Reading the evidence**
- A typed prompt or a sent message proves the user was there. A prompt that an agent, a notification or a scheduled task sent to Claude does not. From plugin version 0.5.2 on these are no longer sent to Timatic; a prompt event from before that may still be one. A commit is weaker: one without the attribution of Claude can still be an agent's. A browser tab can simply have been open.
- One lone message does not explain half an hour, and a meeting that only shows in a message afterwards has no times: both are gaps, with the message as a hint in the question.
- Outside meetings, give each quarter of an hour to the work with the most evidence in it; never book the same time twice.
- A block the user planned alone, without other attendees, is an intention, not work. Use it only when other evidence agrees. Otherwise it is a gap, and the planned block is an option in the question.

**Blocks.** Merge consecutive work on one ticket into one entry and round to the nearest quarter. When several stories of one epic alternate within the hour, book the block on the epic instead of slicing it. Pieces under 15 minutes disappear into the block around them when that is for the same customer. For another customer a piece of 8 minutes or more gets its own quarter, so no client pays for another; anything shorter disappears. Rounding must not make the day longer than the time that was covered.

**Outside working hours** client work is booked like any other, with two traces in a quarter, or one that matches an activity. Name what you left out as too thin. Work the rules exclude does not compete for these quarters.

## 4. Find the ticket

Book on a ticket: an entry without one is accepted, but does not reach a ticket system or Tempo. Internal time for a gap is the exception: it needs no ticket unless the rules name one. Look in this order:

1. The suggestion's ticket.
2. A key in the activity title or URL (`selectedIssue=TIC-12`, `TIC-12: Sync …`), in the branch name or in the calendar title.
3. How the same meeting or work was booked before: `GET /entries?filter[userId]={id}&filter[customerId]={customer}&sort=-startedAt&page[size]=100`.
4. `GET /tickets?filter[customerId]={customer}&filter[search]={words}`. That list is incomplete, so fall back on a search in the ticket system itself when it is connected.
5. **A relevant epic**, when the exact ticket cannot be told: the epic above a related ticket, one this kind of work was booked on before (`ticketType` "Epic" in earlier entries), or an open epic of the project in the ticket system.

An epic that fits is better than a guess at a specific ticket, and neither is a reason to ask. Never make up a key. When even the customer is unclear, read the description of the invitation first: a name can mislead, and internal work must not end up on a client's budget.

Then read `GET /tickets/{key}` for each ticket. It gives the current `customerId` and `budgetId`, which are empty in the ticket that comes along with a suggestion. Never take a budget id from memory or an earlier session: budgets end.

## 5. Ask about the gaps

Ask once, for all days together, before booking anything. Per gap: the day and local time, what came before and after it, the proposed answer and the other options. That context is what helps the user remember.

- Up to four gaps: AskUserQuestion, one question per gap, the proposed answer first and marked "(Recommended)", then the planned work or else the task before the gap. Add another option only when there is a real hint for it.
- More than four: one numbered list in a normal message.

> Do you remember what you did in these gaps?
> 1. **Tue 3 March 10:30–11:15**, after your review for Acme and before the stand-up. Your calendar said "Write proposal". → Internal? Or ACME-14, the proposal you planned?
> 2. **Tue 3 March 15:00–15:45**, after the planning meeting with Globex. → Internal? Or GLX-8, the planning before it?

"I don't know", or no answer for one of the gaps, means the proposed answer. A question dismissed as a whole is not an answer: book nothing and say so.

## 6. Show the day

Show one table per day with the time, ticket, customer, description and what it is based on, and mark guesses. Ask whether it can be booked, and post nothing before the answer.

Skip this step only when the rules say to book directly; the request itself is then the confirmation the `post` tool asks for.

## 7. Book

**Descriptions** can be read by clients. Say what was done in a few words. Leave out health, salary and assessments.

Post to `/entries`, one day at a time:

```json
{"data": {"type": "entries", "attributes": {
  "customerId": "7", "budgetId": 3,
  "ticketId": "TIC-12", "ticketNumber": "TIC-12", "ticketTitle": "Order export",
  "entryType": "regular", "hasOvertime": false, "hasCustomerOvertime": false,
  "startedAt": "2026-03-03T13:00:00Z", "endedAt": "2026-03-03T15:00:00Z",
  "description": "Meeting about the order export", "entrySuggestionId": 123
}}}
```

- **One entry per block**, not per activity as the `post` tool describes: that is for booking a single suggestion as it is.
- **Ticket title** without the key in front, when the title repeats it.
- **Settlement**, exactly one: the ticket's `budgetId`; without a budget `isInternal: true` for internal work, otherwise `isPaidPerHour: true`.
- **Link the suggestion** with `entrySuggestionId` when the entry rests on one; with several, the one with the most time. One suggestion may carry several entries. Do not link when the time is booked on something else than the suggestion was about: Timatic learns from the link how to book the next one. Post the linked entries first and a day in one go, without a trial entry: Timatic rebuilds the open suggestions a minute after the first booking and gives them new ids, and a link to an old id is dropped without an error. If the answers took a while, fetch the suggestions again before posting.
- **Timeout or unclear answer:** read the day's entries again before retrying, or it is booked twice.
- **Refused because the date is locked:** do not retry. Report that the period is closed.

Then read the day's entries once more to check that everything arrived as meant. Correct what you booked wrong yourself with `patch`, and use `delete` only for an entry that should not exist, such as a double one. Entries that were there before are the user's: change or delete those only when they ask for it, and never one with `isInvoiced: true`.

## 8. Check the sources and report

Commits and meetings should reach Timatic by themselves. When git or the calendar shows work that Timatic does not have, a suggestion source is not working, and those hours would have been lost without this check. That is a red flag, also when the day itself could be filled.

Compare per repository, with the events of step 2:

| Seen here | Event `sourceId` |
|---|---|
| The user's own commits that were pushed, by the host of the repository | `github`, `bitbucket` |
| Meetings | `google_calendar` |

Count, do not match one by one: a commit that was never pushed cannot arrive. A source is suspect when it delivered nothing for a repository with clear work. Not a red flag:

- a repository whose work the rules exclude
- a source `GET /suggestion-integrations` does not show as active: mention once that it can be connected

Report in a few lines:

- the total per day
- **🚩 per suspect source** what is missing, with the numbers, since when, and for which repositories: "Bitbucket: 0 events against 26 commits in acme/api on 3 March". Offer to find the cause; do not start on it unasked.
- what else needs attention: something that could not be booked, estimated times, doubtful tickets, client work left out, no lunch, a source that was missing, or existing entries that look wrong: say what is wrong and offer to correct them

Leave out what went as expected: no list of every booking or suggestion.
