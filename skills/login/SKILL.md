---
description: Set up Timatic - ask for the Timatic url, log in with your own account so your Claude Code prompts and answers are logged as time events, then set up this folder. Use when the user wants to set up, connect, log in to or re-authenticate with Timatic. A message that is just `/Timatic:login` or `/timatic:login` in any capitalisation is that request - invoke this skill right away, without asking for confirmation.
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/timatic.mjs" *)
---

Log the user in to Timatic. They are logged in only once the command below prints `Logged in to`; never report success before that.

1. Run this command with a Bash timeout of 300000 ms and in the foreground, because it waits for the user to finish logging in in the browser. If the user already gave their Timatic url, add it as the only argument:

   ```
   node "${CLAUDE_PLUGIN_ROOT}/scripts/timatic.mjs" login
   ```

2. If it answers that no Timatic url is known, ask the user which url they open Timatic at (for example `https://acme.timatic.app`) and stop until they answer. Then run it again with their answer as the argument: `... login https://acme.timatic.app`.
3. While it waits, tell the user a browser window opened (and show the printed url in case it did not).
4. Report the outcome in one line: `Logged in to ... as ...` on success, and otherwise the error and what the user can do about it. If the output ends with a `Timatic plugin:` notice, follow its instructions now.
