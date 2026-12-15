import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bookingRulesPath, saveProject } from '../scripts/lib/config.mjs';
import { typedText } from '../scripts/lib/traces.mjs';
import { useTemporaryHome } from '../test-support/helpers.mjs';

const script = fileURLToPath(new URL('../scripts/timatic.mjs', import.meta.url));

let claudeHome;
let workspace;
let repository;

function run(...args) {
  return execFileSync('node', [script, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CLAUDE_CONFIG_DIR: claudeHome, CLAUDE_PROJECT_DIR: tmpdir(), TZ: 'Europe/Amsterdam' },
  });
}

function git(args, env = {}) {
  execFileSync('git', ['-C', repository, ...args], { stdio: 'ignore', env: { ...process.env, ...env } });
}

function commit(subject, date) {
  git(['commit', '--allow-empty', '-m', subject], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
}

function saveSessionLog(name, lines) {
  mkdirSync(join(claudeHome, 'projects', 'a-project'), { recursive: true });
  writeFileSync(join(claudeHome, 'projects', 'a-project', `${name}.jsonl`), lines.map((line) => JSON.stringify(line)).join('\n'));
}

const prompt = (timestamp, content, cwd = repository) => ({ type: 'user', timestamp, cwd, gitBranch: 'feature/TIC-1', message: { content } });

beforeEach(() => {
  useTemporaryHome();
  claudeHome = mkdtempSync(join(tmpdir(), 'timatic-claude-home-'));
  workspace = mkdtempSync(join(tmpdir(), 'timatic-workspace-'));
  repository = join(workspace, 'api');
  mkdirSync(repository);
  git(['init', '-b', 'feature/TIC-1']);
  git(['config', 'user.email', 'me@example.com']);
  git(['config', 'user.name', 'Me']);
  git(['config', 'commit.gpgsign', 'false']);
  git(['remote', 'add', 'origin', 'git@github.com:acme/api.git']);
});

test('shows the prompts of a day in local time, per repository and with its tracking', () => {
  saveProject(repository, { tracked: true, customerId: 7, customerName: 'Acme' });
  const lines = [
    prompt('2026-03-02T22:59:00.000Z', 'the day before'),
    prompt('2026-03-03T08:00:00.000Z', 'build the export'),
    prompt('2026-03-03T08:20:00.000Z', 'now test it'),
    prompt('2026-03-03T10:00:00.000Z', 'open a pull request'),
    prompt('2026-03-03T23:00:00.000Z', 'the day after'),
  ];
  saveSessionLog('one', lines);
  saveSessionLog('resumed', lines);

  assert.match(run('traces', '2026-03-03'), new RegExp([
    '^# Prompts typed to Claude Code on 2026-03-03: 3',
    '09:00-09:20  github.com/acme/api  \\[feature/TIC-1\\]  2x  \\(tracked: Acme\\)',
    '    09:00 build the export',
    '    09:20 now test it',
    '11:00-11:00  github.com/acme/api  \\[feature/TIC-1\\]  1x  \\(tracked: Acme\\)',
    '    11:00 open a pull request',
  ].join('\n')));
});

test('shows the user\'s own commits, also when the session ran in the folder above the repository', () => {
  commit('the day before', '2026-03-02T12:00:00+01:00');
  commit('feat: export', '2026-03-03T09:15:00+01:00');
  git(['config', 'user.email', 'colleague@example.com']);
  commit('feat: of a colleague', '2026-03-03T09:30:00+01:00');
  git(['config', 'user.email', 'me@example.com']);
  saveSessionLog('one', [prompt('2026-03-03T08:00:00.000Z', 'build the export', workspace)]);

  assert.match(run('traces', '2026-03-03'), /# Own commits on 2026-03-03: 1\n09:15 {2}github\.com\/acme\/api {2}\[feature\/TIC-1\] {2}feat: export\n$/);
});

test('refuses a day it cannot read', () => {
  assert.throws(() => run('traces', 'yesterday'), /Usage: traces <yyyy-mm-dd>/);
});

test('only counts what the user typed', () => {
  const typed = (content, extra = {}) => typedText({ type: 'user', message: { content }, ...extra });

  assert.equal(typed('book  it\nplease'), 'book it please');
  assert.equal(typed([{ type: 'text', text: 'look at this' }, { type: 'image' }]), 'look at this');
  assert.equal(typed('[assistant-quote-1] <assistant_citations>[{"comment": "on \\"TIC-1\\"", "start": 1}]'), 'on "TIC-1"');
  assert.equal(typed([{ type: 'tool_result', content: 'x' }]), null);
  assert.equal(typed('<command-name>/compact</command-name>'), null);
  assert.equal(typed('from a subagent', { isSidechain: true }), null);
  assert.equal(typed('injected', { isMeta: true }), null);
});

test('tells where the booking rules belong until there are any, and then shows them', () => {
  assert.equal(run('booking-rules'), `No booking rules yet. Save them in ${bookingRulesPath()}\n`);

  writeFileSync(bookingRulesPath(), '# My rules\n');

  assert.equal(run('booking-rules'), `${bookingRulesPath()}\n\n# My rules\n`);
});
