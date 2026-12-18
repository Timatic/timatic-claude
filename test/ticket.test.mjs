import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { findTicket, isSentByAgent, ticketFromBranch, ticketInBranch, ticketFromGitCommand, typedText } from '../scripts/lib/ticket.mjs';

test('finds the last ticket key in a text', () => {
  assert.equal(findTicket('Do it like TIM-12, but for TIM-345 please'), 'TIM-345');
  assert.equal(findTicket('nothing to see here'), null);
  assert.equal(findTicket(null), null);
});

test('ignores standards and encodings that look like keys', () => {
  assert.equal(findTicket('Save it as UTF-8 and hash with SHA-256 per ISO-8601'), null);
  assert.equal(findTicket('UTF-8 for ABC-7'), 'ABC-7');
});

test('honours a custom pattern', () => {
  assert.equal(findTicket('see #1234', '#[0-9]+'), '#1234');
});

test('reads the ticket from the git branch, also in lower case', () => {
  const repository = mkdtempSync(join(tmpdir(), 'timatic-git-'));
  execFileSync('git', ['init', '-q', '-b', 'feature/abc-123-login-form'], { cwd: repository });

  assert.equal(ticketFromBranch(repository), 'ABC-123');
});

test('takes the key that starts a part of the branch name, not a word or version further on', () => {
  assert.equal(ticketInBranch('feature/abc-24-release-6.0.1'), 'ABC-24');
  assert.equal(ticketInBranch('chore/laravel-api-foundation-3'), null);
  assert.equal(ticketInBranch('build/release-0.3.2'), null);
});

test('finds no branch ticket outside a git repository', () => {
  assert.equal(ticketFromBranch(mkdtempSync(join(tmpdir(), 'timatic-nogit-'))), null);
});

test('leaves out what other agents, notifications and quoted answers put in a prompt', () => {
  assert.equal(findTicket(typedText('<agent-message from="a1">done with ABC-22</agent-message> now ABC-26')), 'ABC-26');
  assert.equal(findTicket(typedText('[assistant-quote-1] <assistant_citations>the ABC-22 checkout</assistant_citations> ok')), null);
  assert.equal(findTicket(typedText('<task-notification>ABC-22 finished')), null);
  assert.equal(typedText('[T3 Code: the agent in T3 thread "x" sent this message, not the user.] Work on ABC-22'), '');
});

test('recognises a prompt an agent, a notification or a scheduled task sent', () => {
  assert.equal(isSentByAgent('[T3 Code: the agent in T3 thread "x" sent this message, not the user.] Work on ABC-22'), true);
  assert.equal(isSentByAgent('[T3 Code: scheduled task "t1" sent this prompt, not the user typing in this chat.] Check'), true);
  assert.equal(isSentByAgent('<task-notification>\n<status>completed</status>'), true);
  assert.equal(isSentByAgent('<agent-message from="a1">Review done, no findings.</agent-message>'), true);
  assert.equal(isSentByAgent('<scheduled-task name="monthly-hours-reporting">'), true);
  assert.equal(isSentByAgent('Update on pull request #233 (https://github.com/a/b/pull/233), which T3 Code is watching for you:'), true);
  assert.equal(isSentByAgent('Pull request #45 (https://github.com/a/b/pull/45) was merged into main by tom as 3eb89e0, so T3 Code stopped watching it.'), true);
  assert.equal(isSentByAgent('Continue where you left off. Your last turn was cut short, so a command may still run.'), true);
});

test('keeps a prompt the user typed as their own', () => {
  assert.equal(isSentByAgent('Pull request #45 is merged, tag it'), false);
  assert.equal(isSentByAgent('<agent-message from="a1">Review done</agent-message> now fix the tests'), false);
  assert.equal(isSentByAgent('[assistant-quote-1] <assistant_citations>the export</assistant_citations> why?'), false);
  assert.equal(isSentByAgent('Context handoff (delta_since_target_last_seen):\n...\nUser message:\nmake it red'), false);
  assert.equal(isSentByAgent('You are in a side chat beside the main thread. ... why is this slow?'), false);
});

test('reads the ticket of the branch a git command switches to', () => {
  assert.equal(ticketFromGitCommand('cd api && git switch -q -c feature/abc-22-glossary --no-track origin/main'), 'ABC-22');
  assert.equal(ticketFromGitCommand('B=feature/ABC-24-cleanup\ngit -C $r worktree add --quiet -b $B "$W" origin/main'), 'ABC-24');
  assert.equal(ticketFromGitCommand('git checkout -b fix/abc-3-x && git commit -m "like ABC-9"'), 'ABC-3');
  assert.equal(ticketFromGitCommand('git status && echo ABC-5'), null);
  assert.equal(ticketFromGitCommand('git worktree add -q --no-track -b fix/12-ticket-van-de-sessie ../timatic-claude-12 origin/main'), null);
});
