#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod';
import { requestForAgent } from './lib/api.mjs';
import { loadCredentials } from './lib/config.mjs';

const { version } = JSON.parse(readFileSync(new URL('../.claude-plugin/plugin.json', import.meta.url), 'utf8'));

const JSON_API = 'The api speaks json:api: resources sit under "data" with "type", "id" and "attributes"; '
  + 'lists take filter[field]=value, filter[field][gte]=value, page[size], page[number] and include.';

/**
 * A failure is an answer the agent can act on, never a reason for the server to stop.
 */
async function answer(method, path, body) {
  const credentials = loadCredentials();

  if (!credentials) {
    return failure('Not logged in to Timatic. Ask the user to run /timatic:login.');
  }

  try {
    const json = await requestForAgent(credentials, method, path, body);

    return { content: [{ type: 'text', text: JSON.stringify(json) }] };
  } catch (error) {
    return failure(error.status === 401
      ? 'Timatic no longer accepts the login (it expired or was revoked). Ask the user to run /timatic:login.'
      : error.message);
  }
}

function failure(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

serveStdio(() => {
  const server = new McpServer({ name: 'timatic', version }, { capabilities: { tools: {} } });

  server.registerTool('get', {
    title: 'Read from Timatic',
    description: `Read anything the logged-in user may see in Timatic, such as /entry-suggestions, /entries, /customers and /budgets. ${JSON_API}`,
    inputSchema: z.object({
      path: z.string().describe('Path with query string, for example /entry-suggestions?filter[date][gte]=2026-12-08&filter[date][lte]=2026-12-08&include=activities'),
    }),
    annotations: { readOnlyHint: true },
  }, ({ path }) => answer('GET', path));

  server.registerTool('post', {
    title: 'Book in Timatic',
    description: `Book hours (/entries) or record work (/events) for the logged-in user. Nothing else can be written. Confirm the booking with the user first. ${JSON_API} `
      + 'An entry needs customerId, entryType ("regular"), startedAt, endedAt, hasOvertime, hasCustomerOvertime and one settlement: budgetId, isInternal: true or isPaidPerHour: true. '
      + 'It may carry description, ticketNumber, ticketTitle and entrySuggestionId, which books that suggestion. '
      + 'An event needs sourceId, eventTypeId, userId and endedAt (or startedAt), and may carry customerId, budgetId, ticketNumber, title and description.',
    inputSchema: z.object({
      path: z.string().describe('/entries or /events'),
      body: z.record(z.string(), z.unknown()).describe('The json:api document, for example {"data": {"type": "entries", "attributes": {...}}}'),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false },
  }, ({ path, body }) => answer('POST', path, body));

  return server;
});
