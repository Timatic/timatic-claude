import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findProject, loadCredentials, saveCredentials, saveProject, settingsPath } from '../scripts/lib/config.mjs';
import { queuedCount, sendEvents } from '../scripts/lib/events.mjs';
import { handleHook, sessionStartNotice, sessionStartWarning } from '../scripts/timatic.mjs';
import { fakeTimatic, useTemporaryHome } from '../test-support/helpers.mjs';

const script = fileURLToPath(new URL('../scripts/timatic.mjs', import.meta.url));

let project;

function runAsync(args, input) {
  return new Promise((resolve) => {
    const child = spawn('node', [script, ...args], { env: process.env });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.on('close', (status) => resolve({ status, stdout }));
    child.stdin.end(JSON.stringify(input));
  });
}

beforeEach(() => {
  useTemporaryHome();
  project = mkdtempSync(join(tmpdir(), 'timatic-project-'));
  saveProject(project, { tracked: true, customerId: 7, customerName: 'Acme' });
});

test('a prompt becomes an event with the session title as description', () => {
  handleHook('session-start', { session_id: 's1', cwd: project, session_title: 'Login form' }, { branchTicket: null });

  const [event] = handleHook('prompt-submitted', { session_id: 's1', cwd: project, prompt: 'Build ABC-12' }, {
    now: new Date('2026-10-15T10:00:00Z'),
    branchTicket: null,
  });

  assert.equal(event.eventTypeId, 'claude_prompt_submitted');
  assert.equal(event.ticket, 'ABC-12');
  assert.equal(event.description, 'Login form');
  assert.equal(event.project.customerId, 7);
  assert.equal(event.startedAt, null);
});

test('a later prompt keeps the ticket of an earlier one', () => {
  handleHook('prompt-submitted', { session_id: 's2', cwd: project, prompt: 'Build ABC-12' }, { branchTicket: 'BR-1' });

  const [event] = handleHook('prompt-submitted', { session_id: 's2', cwd: project, prompt: 'and add tests' }, { branchTicket: 'BR-1' });

  assert.equal(event.ticket, 'ABC-12');
});

test('a session titled after a ticket books the prompt on that ticket', () => {
  const [event] = handleHook('prompt-submitted', {
    session_id: 's10',
    cwd: project,
    prompt: 'set up the order export',
    session_title: 'ABC-11: order export',
  }, { branchTicket: null });

  assert.equal(event.ticket, 'ABC-11');
});

test('a prompt an agent sent is not sent as activity of the user', () => {
  const events = handleHook('prompt-submitted', {
    session_id: 's30',
    cwd: project,
    prompt: 'Update on pull request #233 (https://github.com/a/b/pull/233), which T3 Code is watching for you: checks passed.',
  });

  assert.deepEqual(events, []);
});

test('Claude finishing a response is not a user action and sends nothing', () => {
  assert.throws(() => handleHook('response-completed', { session_id: 's2', cwd: project }), /Unknown hook/);
});

test('an answered question spans the time the user took to answer', () => {
  handleHook('question-asked', { session_id: 's3', cwd: project, tool_use_id: 't1' }, {
    now: new Date('2026-10-15T10:00:00Z'),
    branchTicket: null,
  });

  const [event] = handleHook('question-answered', { session_id: 's3', cwd: project, tool_use_id: 't1' }, {
    now: new Date('2026-10-15T10:02:00Z'),
    branchTicket: null,
  });

  assert.equal(event.eventTypeId, 'claude_question_answered');
  assert.equal(event.startedAt.toISOString(), '2026-10-15T10:00:00.000Z');
});

test('the ticket comes from the git branch the session starts in', () => {
  execFileSync('git', ['init', '-q', '-b', 'TIM-77-export'], { cwd: project });
  handleHook('session-start', { session_id: 's4', cwd: project });

  const [event] = handleHook('prompt-submitted', { session_id: 's4', cwd: project, prompt: 'Add a csv export' });

  assert.equal(event.ticket, 'TIM-77');
});

test('a branch another session switched to in a folder Claude moved into is not read', () => {
  const repository = join(project, 'api');
  mkdirSync(repository);
  execFileSync('git', ['init', '-q', '-b', 'feature/abc-22-glossary'], { cwd: repository });
  handleHook('session-start', { session_id: 's13', cwd: project });

  const [event] = handleHook('prompt-submitted', { session_id: 's13', cwd: repository, prompt: 'which IP is whitelisted?' });

  assert.equal(event.ticket, null);
});

test('a compacted session does not read the branch of the folder it moved into', () => {
  handleHook('prompt-submitted', { session_id: 's15', cwd: project, prompt: 'work on ABC-24' });

  handleHook('session-start', { session_id: 's15', cwd: project, source: 'compact' }, { branchTicket: 'ABC-22' });

  const [event] = handleHook('prompt-submitted', { session_id: 's15', cwd: project, prompt: 'go on' });

  assert.equal(event.ticket, 'ABC-24');
});

test('the latest ticket the session comes across wins', () => {
  handleHook('session-start', { session_id: 's14', cwd: project, session_title: 'ABC-26: invoice import' }, { branchTicket: null });
  handleHook('command-run', { session_id: 's14', cwd: project, tool_input: { command: 'git switch -c feature/abc-22-glossary' } });
  const [afterBranch] = handleHook('prompt-submitted', { session_id: 's14', cwd: project, prompt: 'go on', session_title: 'ABC-26: invoice import' });

  handleHook('question-asked', { session_id: 's14', cwd: project, tool_use_id: 't1' });
  const [afterAnswer] = handleHook('question-answered', {
    session_id: 's14',
    cwd: project,
    tool_use_id: 't1',
    tool_response: { answers: { 'Which ticket? Your branch belongs to ABC-22.': 'ABC-24' } },
  });

  const [afterRename] = handleHook('prompt-submitted', { session_id: 's14', cwd: project, prompt: 'go on', session_title: 'ABC-30: rename' });

  assert.deepEqual([afterBranch.ticket, afterAnswer.ticket, afterRename.ticket], ['ABC-22', 'ABC-24', 'ABC-30']);
});

test('the hook posts the event to Timatic and stays silent', async () => {
  const timatic = await fakeTimatic(() => ({ status: 201, json: { data: {} } }));
  saveCredentials({ baseUrl: timatic.baseUrl, token: 'secret', user: { id: 3, fullName: 'T', email: 't@x' } });

  // Spawned asynchronously: a synchronous spawn would block the fake server in this process.
  const result = await runAsync(['hook', 'prompt-submitted'], { session_id: 's5', cwd: project, prompt: 'Fix ABC-1', session_title: 'Bugfix' });

  await timatic.close();

  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.equal(timatic.requests.length, 1);

  const [request] = timatic.requests;
  assert.equal(request.url, '/events');
  assert.equal(request.headers.authorization, 'Bearer secret');
  assert.deepEqual(
    { ...request.body.data.attributes, endedAt: undefined },
    {
      sourceId: 'claude_code',
      eventTypeId: 'claude_prompt_submitted',
      userId: '3',
      customerId: '7',
      ticketNumber: 'ABC-1',
      title: `${project.split('/').at(-1)}: Bugfix`,
      description: 'Bugfix',
      endedAt: undefined,
    },
  );
});

test('the title leaves out the folder when the repository is sent', async () => {
  const timatic = await fakeTimatic(() => ({ status: 201, json: { data: {} } }));
  saveCredentials({ baseUrl: timatic.baseUrl, token: 'secret', user: { id: 3, fullName: 'T', email: 't@x' } });
  execFileSync('git', ['init', '-q'], { cwd: project });
  execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/api.git'], { cwd: project });

  await runAsync(['hook', 'prompt-submitted'], { session_id: 's31', cwd: project, prompt: 'Fix it', session_title: 'Bugfix' });

  await timatic.close();

  const { title, metaData } = timatic.requests[0].body.data.attributes;
  assert.equal(title, 'Bugfix');
  assert.equal(metaData.repository, 'acme/api');
});

test('the session start stays silent in a folder Timatic has no mapping for', async () => {
  const timatic = await fakeTimatic(() => ({ json: { data: [] } }));
  saveCredentials({ baseUrl: timatic.baseUrl, token: 't', user: { id: 1, fullName: 'T', email: 't@x' } });
  const repository = mkdtempSync(join(tmpdir(), 'timatic-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: repository });
  execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:someone/hobby.git'], { cwd: repository });
  writeFileSync(settingsPath(), JSON.stringify({ trackedGitRemotePrefixes: ['bitbucket.org/acme'] }));

  const notice = await sessionStartNotice({ cwd: repository });
  await timatic.close();

  assert.equal(notice, '');
  assert.equal(findProject(repository).config, null);
});

test('the session start has Claude ask for a customer for business work Timatic has no mapping for', () => {
  saveCredentials({ baseUrl: 'http://127.0.0.1:9', token: 't', user: { id: 1, fullName: 'T', email: 't@x' } });
  const repository = mkdtempSync(join(tmpdir(), 'timatic-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: repository });
  execFileSync('git', ['remote', 'add', 'origin', 'https://bitbucket.org/Acme/shop.git'], { cwd: repository });
  writeFileSync(settingsPath(), JSON.stringify({ trackedGitRemotePrefixes: ['github.com/acme', 'bitbucket.org/acme/'] }));

  const result = spawnSync('node', [script, 'hook', 'session-start'], {
    input: JSON.stringify({ session_id: 's6', cwd: repository }),
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_PLUGIN_ROOT: '/plugin' },
  });

  const { additionalContext } = JSON.parse(result.stdout).hookSpecificOutput;
  assert.match(additionalContext, /timatic:track skill/);
  assert.match(additionalContext, /node "\/plugin\/scripts\/timatic.mjs" track off/);
});

test('the session start tells the user once about events Timatic refused', async () => {
  const timatic = await fakeTimatic(() => ({ status: 422, json: { message: 'The selected data.attributes.budget id is invalid.' } }));
  saveCredentials({ baseUrl: timatic.baseUrl, token: 't', user: { id: 1, fullName: 'T', email: 't@x' } });
  await sendEvents(loadCredentials(), [{ data: { type: 'events', attributes: {} } }]);
  await timatic.close();

  const result = spawnSync('node', [script, 'hook', 'session-start'], {
    input: JSON.stringify({ session_id: 's13', cwd: project }),
    encoding: 'utf8',
  });

  assert.equal(JSON.parse(result.stdout).systemMessage,
    'Timatic: refused 1 event(s), which are lost (last error: POST /events answered 422: The selected data.attributes.budget id is invalid.).');
  assert.equal(sessionStartWarning({ cwd: project }), '');
});

test('a folder below a declined folder is not declined', () => {
  saveProject(project, { tracked: false });
  const repository = join(project, 'api');
  mkdirSync(repository);
  execFileSync('git', ['init', '-q'], { cwd: repository });

  assert.equal(findProject(repository).config, null);
});

test('a folder below a declined folder stays undecided when a folder above that is tracked', () => {
  const declined = join(project, 'private');
  const subfolder = join(declined, 'notes');
  mkdirSync(subfolder, { recursive: true });
  saveProject(declined, { tracked: false });

  assert.equal(findProject(subfolder).config, null);
});

test('the session start warns about a tracked folder that no longer exists', () => {
  saveCredentials({ baseUrl: 'http://127.0.0.1:9', token: 't', user: { id: 1, fullName: 'T', email: 't@x' } });
  const moved = mkdtempSync(join(tmpdir(), 'timatic-moved-'));
  saveProject(moved, { tracked: true, customerId: 7 });
  rmSync(moved, { recursive: true });

  assert.equal(sessionStartWarning({ cwd: project }), `Timatic: ${moved} is tracked but no longer exists; run /timatic:track where it moved to.`);
});

test('the session start only suggests logging in before Timatic is set up', async () => {
  const undecided = mkdtempSync(join(tmpdir(), 'timatic-bare-'));

  const notice = await sessionStartNotice({ cwd: undecided });

  assert.match(notice, /\/timatic:login/);
  assert.doesNotMatch(notice, /Should Timatic track/);
});

test('the session start stays silent in a folder the user declined', async () => {
  saveProject(project, { tracked: false });

  assert.equal(await sessionStartNotice({ cwd: project }), '');
});

test('a subfolder follows the choice made for its parent', () => {
  const subfolder = join(project, 'packages', 'api');
  mkdirSync(subfolder, { recursive: true });

  const [event] = handleHook('prompt-submitted', { session_id: 's7', cwd: subfolder, prompt: 'hi' }, { branchTicket: null });

  assert.equal(event.project.customerId, 7);
});

test('an event in a git repository names that repository', () => {
  const repository = mkdtempSync(join(tmpdir(), 'timatic-git-'));
  execFileSync('git', ['init', '-q'], { cwd: repository });
  execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/api.git'], { cwd: repository });
  saveProject(repository, { tracked: true, customerId: 7 });

  const [event] = handleHook('prompt-submitted', { session_id: 's11', cwd: repository, prompt: 'hi' }, { branchTicket: null });

  assert.equal(event.remote, 'github.com/acme/api');
});

test('nothing is sent from a folder the user declined', () => {
  saveProject(project, { tracked: false });

  assert.deepEqual(handleHook('prompt-submitted', { session_id: 's8', cwd: project, prompt: 'hi' }, { branchTicket: null }), []);
});

test('events from before the decision are sent once the user says yes', () => {
  const undecided = mkdtempSync(join(tmpdir(), 'timatic-undecided-'));

  assert.deepEqual(handleHook('prompt-submitted', { session_id: 's9', cwd: undecided, prompt: 'hi' }, { branchTicket: null }), []);

  saveProject(undecided, { tracked: true, customerId: 8 });

  const events = handleHook('prompt-submitted', { session_id: 's9', cwd: undecided, prompt: 'go on' }, { branchTicket: null });

  assert.deepEqual(events.map((event) => event.eventTypeId), ['claude_prompt_submitted', 'claude_prompt_submitted']);
  assert.equal(events[0].project.customerId, 8);
});

test('a hook never fails, even on garbage input', () => {
  const result = spawnSync('node', [script, 'hook', 'prompt-submitted'], { input: 'not json', encoding: 'utf8', env: process.env });

  assert.equal(result.status, 0);
});

test('keeps events while Timatic refuses the token and sends them once the user logs in again', async () => {
  const refusing = await fakeTimatic(() => ({ status: 401, json: { message: 'Unauthenticated.' } }));
  saveCredentials({ baseUrl: refusing.baseUrl, token: 'old', user: { id: 3, fullName: 'T', email: 't@x' } });

  await runAsync(['hook', 'prompt-submitted'], { session_id: 's11', cwd: project, prompt: 'one', session_title: 'Work' });
  await runAsync(['hook', 'prompt-submitted'], { session_id: 's11', cwd: project, prompt: 'two', session_title: 'Work' });
  await refusing.close();

  assert.equal(queuedCount(), 2);
  assert.ok(loadCredentials().rejectedAt);
  assert.match(await sessionStartNotice({ cwd: project }), /no longer accepts the login/);

  const accepting = await fakeTimatic(() => ({ status: 201, json: {} }));
  saveCredentials({ baseUrl: accepting.baseUrl, token: 'new', user: { id: 3, fullName: 'T', email: 't@x' } });
  const result = await sendEvents(loadCredentials(), []);
  await accepting.close();

  assert.equal(result.sent, 2);
  assert.equal(queuedCount(), 0);
  assert.equal(await sessionStartNotice({ cwd: project }), '');
});

test('the session start silently saves the mapping Timatic has for the repository', async () => {
  const timatic = await fakeTimatic((request) => {
    if (request.url.startsWith('/git-repository-mappings?')) {
      return { json: { data: [{ type: 'git-repository-mappings', id: 'bitbucket.org/acme/shop', attributes: { customerId: '8', budgetId: null } }] } };
    }

    return { json: { data: { type: 'customers', id: '8', attributes: { name: 'Globex' } } } };
  });
  saveCredentials({ baseUrl: timatic.baseUrl, token: 't', user: { id: 1, fullName: 'T', email: 't@x' } });
  const repository = mkdtempSync(join(tmpdir(), 'timatic-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: repository });
  execFileSync('git', ['remote', 'add', 'origin', 'git@bitbucket.org:acme/shop.git'], { cwd: repository });

  const notice = await sessionStartNotice({ cwd: repository });
  await timatic.close();

  assert.equal(notice, '');
  assert.equal(findProject(repository).config.customerId, 8);
  assert.equal(findProject(repository).config.customerName, 'Globex');
  assert.equal(findProject(repository).config.tracked, true);
});
