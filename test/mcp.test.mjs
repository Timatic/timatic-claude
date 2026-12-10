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
 * Starts the server the way Claude Code does and calls one tool over stdio.
 */
async function callTool(name, args) {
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

      if (message.id === id) {
        return message;
      }
    }
  };

  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } });
  await answerTo(1);
  send({ method: 'notifications/initialized' });
  send({ id: 2, method: 'tools/call', params: { name, arguments: args } });
  const { result } = await answerTo(2);
  child.kill();

  return result;
}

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
