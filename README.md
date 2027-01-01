# Timatic for Claude Code

A Claude Code plugin that logs your work in [Timatic](https://github.com/timatic/timatic-backend).
Every prompt you send and every question of Claude's you answer becomes an event on Timatic's
`/events` api. Timatic turns those events into activities and entry suggestions per customer and
ticket.

## Install

In a terminal:

```
claude plugin marketplace add Timatic/timatic-claude
claude plugin install timatic@timatic
```

Then start Claude Code and log in:

```
/timatic:login
```

Nothing is tracked until you have logged in. In a Claude Code session that was already open, run
`/reload-plugins` first.

Claude Code reads the repository's default branch, and needs access to it: for a private
repository, your own git credentials must be able to clone it. Run `/plugin marketplace update
timatic` to pick up a new version.

To roll it out to a whole team, add the marketplace and plugin to a project's
`.claude/settings.json`; Claude Code then offers to install it to everyone who trusts that folder:

```json
{
  "extraKnownMarketplaces": {
    "timatic": { "source": { "source": "github", "repo": "Timatic/timatic-claude" } }
  },
  "enabledPlugins": { "timatic@timatic": true }
}
```

The plugin needs `node` 20 or later on your `PATH`.

## After logging in

The plugin gets a token of its own. It expires only after 90 days without use: every use pushes the
expiry forward, so while you keep using Claude Code you never have to log in again. Set
`TIMATIC_URL` to skip the question for the url, for example when rolling the plugin out to a team.

Tracking runs silently: a repository Timatic maps in its Bitbucket or GitHub integration is tracked
on that customer, everything else is not tracked. Use `/timatic:track` to track a folder yourself,
or to stop tracking one. Tracking a folder covers the folders below it; stopping covers only the
folder itself.

When Timatic refuses events, cannot be reached, or no longer accepts the login, the next session
start says so in one line, so lost work never goes unnoticed.

## Business work without a mapping

To make sure business work is never silently lost, an organisation lists the git remotes that
hold it in the plugin's `settings.json` (see "Where things are stored"), for example rolled out to
everyone through MDM:

```json
{
  "trackedGitRemotePrefixes": ["github.com/acme", "bitbucket.org/acme"]
}
```

Or let Claude add one with `/timatic:tracked-prefixes add github.com/acme`. Prefixes are in `host/owner` form, whether you clone over ssh or https. When
Claude Code starts in a repository under one of them that Timatic has no mapping for, Claude says so
and asks for the customer and budget.

## Sharing a repository's mapping with your team

Map the repository in Timatic's Bitbucket or GitHub integration. The first time someone starts
Claude Code in a clone of it, the plugin finds that mapping by the git remote and saves it for them,
without asking anything.

For a repository Timatic does not know, `/timatic:track` asks where to save the customer and budget.
Saved for yourself (the default), they stay in the plugin's own data, keyed by the git remote so
every clone of it finds them. Saved in the repository, they go to `.claude/timatic.json`
at its root; commit it and a teammate with the plugin is tracked on the same customer and budget.
A personal mapping beats the repository's file.
Whether to track stays personal, so `/timatic:track off` still opts a teammate out. Add
`ticketPattern` to this file for a repository whose tickets use another key format.

```json
{
  "customerId": 8,
  "customerName": "Globex",
  "budgetId": null,
  "budgetTitle": null
}
```

## Commands

| Command | What it does |
|---|---|
| `/timatic:login` | Set up: ask for the url and log in, or log in again after the token expired |
| `/timatic:logout` | Revoke this installation's token |
| `/timatic:tracked-prefixes [list\|add\|remove <prefix>]` | Manage the git remote prefixes of business work |
| `/timatic:track [off\|customer]` | Track the current folder and choose its customer and optional budget, or stop tracking it |
| `/timatic:book-hours [day]` | Book the hours of a day or a week, see below |

## Reading and booking from a session

The plugin brings an MCP server, so Claude can look things up in Timatic and book your hours with
the login of the plugin, for example "which suggestions do I have for last Monday?" or "book this
morning on ticket TIC-1". It offers these tools:

| Tool | What it does |
|---|---|
| `mcp__plugin_timatic_timatic__endpoints` | List what Timatic offers, with the filters and fields of each path, from Timatic's own api description |
| `mcp__plugin_timatic_timatic__get` | Read any path of the Timatic api you may see |
| `mcp__plugin_timatic_timatic__post` | Book hours (`/entries`) or record work (`/events`); nothing else can be created |
| `mcp__plugin_timatic_timatic__patch` | Change one of your own entries |
| `mcp__plugin_timatic_timatic__delete` | Delete one of your own entries; Claude Code asks you before every call, as for an export |
| `mcp__plugin_timatic_timatic__export` | Have Timatic mail you an export; Claude Code asks you before every call, also in auto mode, and refuses when nobody can answer |

Whose hours you may book is decided by Timatic, as in the app. Changing and deleting is limited to your
own entries, also when Timatic lets you change those of others. The token is only ever sent to the
Timatic you logged in to. A read cannot make Timatic send mail; only the export tool can, and
asking you first is Claude Code's part, which the plugin requests for that tool.

## Booking a whole day

Ask "book my hours for Friday" or run `/timatic:book-hours yesterday`. Claude starts from your
suggestions and explains the gaps with your own commits in the repositories you track and, when you
have connected them to Claude, your calendar, sent mail and chat. It asks what you did in the gaps
nobody can explain, shows you the day and books it once you agree. When your commits or meetings
never reached Timatic, it says which source is not delivering.

The first time, it asks for your working hours and the ticket for unexplained time. Those rules are
yours: they stay in `booking-rules.md` in the plugin's own data, where you can add others, such as
what should never be booked or "book directly, without showing me the day first".

What it reads to explain the gaps goes to Claude, like anything else in a session. Timatic only
receives the entries.

## What is sent

| Moment | Hook | Event type | Time span |
|---|---|---|---|
| You send a prompt | `UserPromptSubmit` | `claude_prompt_submitted` | Ends when you send it; Timatic estimates the time spent writing |
| You answer a question from Claude | `PostToolUse` on `AskUserQuestion` | `claude_question_answered` | From the question to your answer |

A prompt you did not type is not sent: a message or report from another agent, a pull request
update, a task notification or a scheduled task. Such a prompt is recognised by how it opens
(`[T3 Code: `, `<scheduled-task`, `Update on pull request #`, `Pull request #… was merged`), or by
holding nothing but `<agent-message>` or `<task-notification>` blocks.

Each event carries:

- `sourceId`: `claude_code`
- `userId`: the user you logged in as
- `customerId`: the customer chosen for the folder (Timatic overrides it for a mapped ticket, see below)
- `budgetId`: the budget chosen for the folder, if any
- `ticketNumber`: the ticket, when one is known (see below)
- `title`: the description below, with the folder name in front when the folder has no git remote, or
  `Claude Code: <folder name>` without a description
- `description`: the session name, as set with `/rename`, or else a summary of your prompts of the
  last 15 minutes
- `metaData`: for a folder inside a git repository, its origin as `repository` (`owner/name`), `host`
  and `repositoryUrl`

Your prompt text and Claude's responses are **not** sent to Timatic. Prompts are searched locally
for a ticket key. When the session has no name, the plugin asks Claude Code itself
(`claude -p --model haiku`, without tools) to summarise the prompts of the last quarter of an hour
in at most ten words, and sends only that summary. This runs in the background and only for folders
you track. Set `TIMATIC_CLAUDE_BIN` if `claude` is not on the `PATH` of your hooks.

Nothing is sent from a folder that is not tracked. Before a folder is set up, events of the current
session are held and sent once you choose a customer for it. When Timatic cannot be reached, or no longer accepts your
login, events are queued (up to 500, for at most 30 days) and sent with the next event or right after
`/timatic:login`. Events queued under another Timatic user are dropped when you log in.

## Ticket detection

The plugin looks for a Jira style key such as `ABC-123`. The session keeps the latest ticket it comes
across, from:

1. The git branch of the folder the session starts in, for example `feature/abc-123-login-form`
2. The session name, when it changes, for example to `ABC-123: login form`
3. A prompt you type; the last key in it counts. Text that came along without you typing it
   (messages from other agents, task notifications, quoted answers) is skipped
4. A branch or worktree Claude switches to with `git switch`, `git checkout` or `git worktree add`
5. Your answer to a question Claude asks you, such as which ticket to work on

The branch of a folder Claude moves into later is not read: another session may have switched it.

Common look-alikes such as `UTF-8`, `SHA-256` and `ISO-8601` are ignored. For another key format,
set `ticketPattern` (a JavaScript regular expression) in the repository's `.claude/timatic.json`, or
on the folder in `projects.json` (see below).

## Customer and budget from the ticket

A ticket is the best evidence of where work belongs: one repository can hold work for several
customers, but a ticket belongs to one. When an event names a ticket whose project is mapped in
Timatic (for Jira: the project mapping in the Jira integration), Timatic books the event on that
customer and budget, whatever the folder says. The folder's customer and budget cover everything
else.

When you set up a folder, Claude first looks up the ticket in the git branch and proposes its
customer and budget.

## Where things are stored

In `~/.config/timatic-claude/` (or `$XDG_CONFIG_HOME/timatic-claude`, or `$TIMATIC_HOME`):

- `credentials.json`: your token, readable by you only
- `settings.json`: the `trackedGitRemotePrefixes` of business work, see above
- `projects.json`: per git remote (or per folder outside git repositories), whether it is tracked
  and, unless the repository's `.claude/timatic.json` covers it, on which customer and budget. You can also add `isInternal` and `ticketPattern` to a folder here.
- `booking-rules.md`: your own rules for `/timatic:book-hours`
- `sessions/`: per session, its title, ticket, the prompts of the last 15 minutes and their
  summary. Pruned after 14 days.
- `queue.json`: events waiting for Timatic to be reachable

Set `TIMATIC_DEBUG=1` to see hook errors on stderr.

## Development

```
npm install
npm test
claude --plugin-dir .
```

The hooks and commands run through `scripts/timatic.mjs` and need no dependencies, so tracking
keeps working when an install fails. Only the MCP server, `scripts/mcp.mjs`, uses the MCP SDK;
Claude Code installs it from `package-lock.json` when it installs or updates the plugin.
