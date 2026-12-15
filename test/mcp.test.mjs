import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { requestForAgent } from '../scripts/lib/api.mjs';
import { saveCredentials } from '../scripts/lib/config.mjs';
import { fakeTimatic, useTemporaryHome } from '../test-support/helpers.mjs';

const script = fileURLToPath(new URL('../scripts/mcp.mjs', import.meta.url));

/**
 * Starts the server the way Claude Code does and sends it one request over stdio.
 */
async function ask(method, params) {
  const child = spawn('node', [script], { env: process.env, stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const answerTo = async (id) => {
    for (;;) {
      const { value, done } = await lines.next();

      if (done) {
        throw new Error(`The server closed before answering request ${id}.`);
      }

      const message = JSON.parse(value);

      if (message.id === id && message.method === undefined) {
        return message;
      }
    }
  };

  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } });
  await answerTo(1);
  send({ method: 'notifications/initialized' });
  send({ id: 2, method, params });
  const { result } = await answerTo(2);
  child.kill();

  return result;
}

const callTool = (name, args) => ask('tools/call', { name, arguments: args });

const apiDescription = {
  paths: {
    '/entries': {
      get: { parameters: [{ name: 'filter[startedAt][gte]', in: 'query' }, { name: 'include', in: 'query' }] },
      post: { summary: 'Book hours', requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Entry' } } } } },
    },
    '/entries/{entryId}': { get: {}, patch: {}, delete: {} },
    '/customers': { post: {} },
    '/budgets/export-mail': { get: { summary: 'Queue an export' } },
  },
  components: { schemas: { Entry: { type: 'object', required: ['customerId'] } } },
};

beforeEach(() => {
  useTemporaryHome();
});

test('gets a path of the Timatic api with the login of the plugin', async () => {
  const timatic = await fakeTimatic(() => ({ json: { data: [{ type: 'entrySuggestions', id: '5' }] } }));
  saveCredentials({ baseUrl: timatic.baseUrl, token: 'secret', user: { id: 3, fullName: 'T', email: 't@x' } });

  const result = await callTool('get', { path: '/entry-suggestions?filter[date]=2026-12-08' });
  await timatic.close();

  assert.equal(timatic.requests[0].method, 'GET');
  assert.equal(timatic.requests[0].url, '/entry-suggestions?filter[date]=2026-12-08');
  assert.equal(timatic.requests[0].headers.authorization, 'Bearer secret');
  assert.deepEqual(JSON.parse(result.content[0].text), { data: [{ type: 'entrySuggestions', id: '5' }] });
});

test('books an entry', async () => {
  const timatic = await fakeTimatic(() => ({ status: 201, json: { data: { type: 'entries', id: '9' } } }));
  saveCredentials({ baseUrl: timatic.baseUrl, token: 'secret', user: { id: 3, fullName: 'T', email: 't@x' } });
  const entry = { data: { type: 'entries', attributes: { customerId: '7', startedAt: '2026-12-08T09:00:00Z', endedAt: '2026-12-08T10:00:00Z' } } };

  const result = await callTool('post', { path: '/entries', body: entry });
  await timatic.close();

  assert.equal(timatic.requests[0].method, 'POST');
  assert.equal(timatic.requests[0].url, '/entries');
  assert.deepEqual(timatic.requests[0].body, entry);
  assert.deepEqual(JSON.parse(result.content[0].text), { data: { type: 'entries', id: '9' } });
});

test('refuses to post anywhere but entries and events', async () => {
  const timatic = await fakeTimatic(() => ({ json: {} }));
  saveCredentials({ baseUrl: timatic.baseUrl, token: 'secret', user: { id: 3, fullName: 'T', email: 't@x' } });

  const result = await callTool('post', { path: '/entries/../users', body: { data: {} } });
  await timatic.close();

  assert.equal(result.isError, true);
  assert.deepEqual(timatic.requests, []);
});

test("changes and deletes the user's own entry", async () => {
  const timatic = await fakeTimatic(({ method }) => (method === 'DELETE'
    ? { status: 204 }
    : { json: { data: { type: 'entries', id: '9', attributes: { userId: '3' } } } }));
  saveCredentials({ baseUrl: timatic.baseUrl, token: 'secret', user: { id: 3, fullName: 'T', email: 't@x' } });
  const change = { data: { type: 'entries', attributes: { endedAt: '2026-12-08T10:00:00Z' } } };

  const changed = await callTool('patch', { entryId: '9', body: change });
  const deleted = await callTool('delete', { entryId: '9' });
  await timatic.close();

  assert.equal(changed.isError, undefined);
  assert.equal(deleted.content[0].text, 'Entry 9 is deleted.');
  assert.deepEqual(timatic.requests.map(({ method, url }) => `${method} ${url}`), [
    'GET /entries/9', 'PATCH /entries/9', 'GET /entries/9', 'DELETE /entries/9',
  ]);
  assert.deepEqual(timatic.requests[1].body, change);
});

test('refuses to change or delete the entry of someone else', async () => {
  const timatic = await fakeTimatic(() => ({ json: { data: { type: 'entries', id: '9', attributes: { userId: '4', userFullName: 'Kim' } } } }));
  saveCredentials({ baseUrl: timatic.baseUrl, token: 'secret', user: { id: 3, fullName: 'T', email: 't@x' } });

  const changed = await callTool('patch', { entryId: '9', body: { data: {} } });
  const deleted = await callTool('delete', { entryId: '9' });
  await timatic.close();

  assert.match(changed.content[0].text, /belongs to Kim/);
  assert.match(deleted.content[0].text, /belongs to Kim/);
  assert.deepEqual(timatic.requests.map(({ method }) => method), ['GET', 'GET']);
});

test('never sends the token to another host than the one logged in to', async () => {
  const credentials = { baseUrl: 'https://api.acme.timatic.app', token: 'secret' };

  for (const path of ['.elsewhere.invalid/customers', '@elsewhere.invalid/customers']) {
    await assert.rejects(requestForAgent(credentials, 'GET', path), /is not a path of the Timatic api/);
  }
});

test('asks to log in when the plugin has no login', async () => {
  const result = await callTool('get', { path: '/customers' });

  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /\/timatic:login/);
});

test('lists what can be read and booked, from the api description of Timatic', async () => {
  const timatic = await fakeTimatic(() => ({ json: apiDescription }));
  saveCredentials({ baseUrl: timatic.baseUrl, token: 'secret', user: { id: 3, fullName: 'Tess', email: 't@x' } });

  const result = await callTool('endpoints', {});
  await timatic.close();

  assert.equal(timatic.requests[0].url, '/api.json');
  assert.equal(result.content[0].text, [
    'You are user 3 (Tess). This list comes from the api description of Timatic, which may leave endpoints out.',
    'GET /entries — query: filter[startedAt][gte], include',
    'POST /entries — Book hours',
    'GET /entries/{entryId}',
    'PATCH /entries/{entryId}',
    'DELETE /entries/{entryId}',
    'GET /budgets/export-mail — Queue an export — mails the user, so only through the export tool',
  ].join('\n'));
});

test('describes the parameters and body of one endpoint', async () => {
  const timatic = await fakeTimatic(() => ({ json: apiDescription }));
  saveCredentials({ baseUrl: timatic.baseUrl, token: 'secret', user: { id: 3, fullName: 'Tess', email: 't@x' } });

  const result = await callTool('endpoints', { path: '/entries' });
  await timatic.close();

  assert.deepEqual(JSON.parse(result.content[0].text), {
    GET: { parameters: [{ name: 'filter[startedAt][gte]', in: 'query' }, { name: 'include', in: 'query' }], body: null },
    POST: { summary: 'Book hours', parameters: [], body: { type: 'object', required: ['customerId'] } },
  });
});

test('does not let a read send mail, however the path is spelled', async () => {
  const timatic = await fakeTimatic(() => ({ json: {} }));
  const credentials = { baseUrl: timatic.baseUrl, token: 'secret' };

  for (const path of ['/budgets/export-mail?exportType=hours', '/budgets/export%2Dmail', '/budgets/export-mail/', '//budgets/export-mail']) {
    await assert.rejects(requestForAgent(credentials, 'GET', path), /only through the export tool/);
  }

  await timatic.close();
  assert.deepEqual(timatic.requests, []);
});

test('mails an export through the tool Claude Code asks the user about on every call', async () => {
  const timatic = await fakeTimatic(() => ({ status: 202, json: { message: 'Export started.' } }));
  saveCredentials({ baseUrl: timatic.baseUrl, token: 'secret', user: { id: 3, fullName: 'Tess', email: 't@x' } });

  const { tools } = await ask('tools/list', {});
  const result = await callTool('export', { parameters: { exportType: 'hours', year: 2026, month: 11 } });
  await timatic.close();

  assert.equal(tools.find((tool) => tool.name === 'export')._meta['anthropic/requiresUserInteraction'], true);
  assert.equal(tools.find((tool) => tool.name === 'delete')._meta['anthropic/requiresUserInteraction'], true);
  assert.equal(tools.find((tool) => tool.name === 'get')._meta, undefined);
  assert.equal(timatic.requests[0].url, '/budgets/export-mail?exportType=hours&year=2026&month=11');
  assert.deepEqual(JSON.parse(result.content[0].text), { message: 'Export started.' });
});
