#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod';
import { ApiError, changeOwnEntry, ENTRY_PATH, EXPORT_MAIL_PATH, POSTABLE_PATHS, request, requestForAgent, sendsMail } from './lib/api.mjs';
import { loadCredentials } from './lib/config.mjs';

const { version } = JSON.parse(readFileSync(new URL('../.claude-plugin/plugin.json', import.meta.url), 'utf8'));

const JSON_API = 'The api speaks json:api: resources sit under "data" with "type", "id" and "attributes". '
  + 'The endpoints tool lists every path with its filters, and the fields of one path.';

const ENTRY_ID = z.string().regex(/^\d+$/).describe('The id of the entry, for example "123"');

/** Claude Code prompts a person on every call of a tool marked this way, also in auto mode, and denies it when nobody can answer. */
const ASKS_THE_USER = { 'anthropic/requiresUserInteraction': true };

/**
 * A failure is an answer the agent can act on, never a reason for the server to stop.
 *
 * @param {(credentials: object) => Promise<unknown>} respond
 */
async function answer(respond) {
  const credentials = loadCredentials();

  if (!credentials) {
    return failure('Not logged in to Timatic. Ask the user to run /timatic:login.');
  }

  try {
    const result = await respond(credentials);

    return { content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result) }] };
  } catch (error) {
    return failure(error.status === 401
      ? 'Timatic no longer accepts the login (it expired or was revoked). Ask the user to run /timatic:login.'
      : error.message);
  }
}

function failure(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

/**
 * Timatic publishes its own api description, so the list never lags behind the Timatic the
 * user is logged in to. Only what the tools can do is listed.
 */
async function describeEndpoints({ baseUrl, user }, path) {
  const description = await request(baseUrl, '/api.json');
  const operationsOf = (pathItem, itsPath) => Object.entries(pathItem)
    .filter(([method]) => method === 'get'
      || (method === 'post' && POSTABLE_PATHS.includes(itsPath))
      || (['patch', 'delete'].includes(method) && itsPath === ENTRY_PATH))
    .map(([method, operation]) => ({
      method: method.toUpperCase(),
      summary: operation.summary?.split('\n')[0],
      parameters: withReferencesResolved(description, operation.parameters ?? []),
      body: withReferencesResolved(description, operation.requestBody?.content?.['application/json']?.schema ?? null),
    }));

  if (path !== undefined) {
    if (!description.paths?.[path]) {
      throw new ApiError(0, `The api description has no "${path}". Call endpoints without a path for the list.`);
    }

    return Object.fromEntries(operationsOf(description.paths[path], path).map(({ method, ...operation }) => [method, operation]));
  }

  const lines = Object.entries(description.paths ?? {}).flatMap(([itsPath, pathItem]) => operationsOf(pathItem, itsPath)
    .map(({ method, summary, parameters }) => {
      const query = parameters.filter((parameter) => parameter.in === 'query').map((parameter) => parameter.name);

      return [
        `${method} ${itsPath}`,
        summary,
        query.length > 0 ? `query: ${query.join(', ')}` : null,
        sendsMail(itsPath) ? 'mails the user, so only through the export tool' : null,
      ].filter(Boolean).join(' — ');
    }));

  return [
    `You are user ${user.id} (${user.fullName}). This list comes from the api description of Timatic, which may leave endpoints out.`,
    ...lines,
  ].join('\n');
}

function withReferencesResolved(description, node, depth = 0) {
  if (Array.isArray(node)) {
    return node.map((item) => withReferencesResolved(description, item, depth));
  }

  if (node === null || typeof node !== 'object') {
    return node;
  }

  if (typeof node.$ref === 'string') {
    const target = node.$ref.replace(/^#\//, '').split('/').reduce((parent, key) => parent?.[key], description);

    // A schema may refer to itself; ten levels is deeper than any request goes.
    return depth > 10 ? {} : withReferencesResolved(description, target ?? {}, depth + 1);
  }

  return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, withReferencesResolved(description, value, depth)]));
}

serveStdio(() => {
  const server = new McpServer({ name: 'timatic', version }, { capabilities: { tools: {} } });

  server.registerTool('endpoints', {
    title: 'What Timatic offers',
    description: 'List what can be read, booked and changed in Timatic, with the filters of each path. Pass a path from that list for its parameters and the fields of its body. Start here.',
    inputSchema: z.object({
      path: z.string().optional().describe('A path exactly as listed, for example /entries or /entries/{entryId}'),
    }),
    annotations: { readOnlyHint: true },
  }, ({ path }) => answer((credentials) => describeEndpoints(credentials, path)));

  server.registerTool('get', {
    title: 'Read from Timatic',
    description: `Read anything the logged-in user may see in Timatic, such as /entry-suggestions, /entries, /customers and /budgets. ${JSON_API} `
      + 'A date filter needs an operator, as in filter[date][gte]=2026-12-08&filter[date][lte]=2026-12-08; one without an operator is ignored and returns every day.',
    inputSchema: z.object({
      path: z.string().describe('Path with query string, for example /entry-suggestions?filter[date][gte]=2026-12-08&filter[date][lte]=2026-12-08&include=suggestionBlocks'),
    }),
    annotations: { readOnlyHint: true },
  }, ({ path }) => answer((credentials) => requestForAgent(credentials, 'GET', path)));

  server.registerTool('post', {
    title: 'Book in Timatic',
    description: `Book hours (/entries) or record work (/events) for the logged-in user. Nothing else can be created. Confirm the booking with the user first. ${JSON_API} `
      + 'An entry also needs one settlement: budgetId, isInternal: true or isPaidPerHour: true. '
      + 'To book a suggestion, read it with include=suggestionBlocks,ticket. It has no times of its own: post one entry per suggestion block, '
      + 'with the startedAt and endedAt of that block and the id of the suggestion as entrySuggestionId. Take customerId and the ticket '
      + '(ticketId, ticketNumber, ticketType, and title as ticketTitle) from the suggestion, the description from its first block, '
      + 'entryType "regular", hasOvertime and hasCustomerOvertime false. Settlement: isInternal: true when the first block is '
      + 'internal, otherwise the budgetId of the suggestion, or isPaidPerHour: true when it has none.',
    inputSchema: z.object({
      path: z.string().describe(POSTABLE_PATHS.join(' or ')),
      body: z.record(z.string(), z.unknown()).describe('The json:api document, for example {"data": {"type": "entries", "attributes": {...}}}'),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false },
  }, ({ path, body }) => answer((credentials) => requestForAgent(credentials, 'POST', path, body)));

  server.registerTool('patch', {
    title: 'Change an entry in Timatic',
    description: `Change an entry of the logged-in user. Confirm the change with the user first, unless it corrects what you just booked for them. ${JSON_API} `
      + 'Send only the attributes that change. For another ticket send ticketId, ticketNumber, ticketType and ticketTitle together, '
      + 'and customerId and the settlement when those differ too. Timatic refuses an entry that is locked or lies in a closed period.',
    inputSchema: z.object({
      entryId: ENTRY_ID,
      body: z.record(z.string(), z.unknown()).describe('The json:api document, for example {"data": {"type": "entries", "attributes": {"endedAt": "2026-12-08T10:00:00Z"}}}'),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true },
  }, ({ entryId, body }) => answer((credentials) => changeOwnEntry(credentials, 'PATCH', entryId, body)));

  server.registerTool('delete', {
    title: 'Delete an entry from Timatic',
    description: 'Delete an entry of the logged-in user. Claude Code asks the user before every call, so first say which day, time and ticket it is. '
      + 'To correct an entry, use patch. Timatic refuses an entry that is locked or lies in a closed period.',
    inputSchema: z.object({ entryId: ENTRY_ID }),
    annotations: { readOnlyHint: false, destructiveHint: true },
    _meta: ASKS_THE_USER,
  }, ({ entryId }) => answer(async (credentials) => {
    await changeOwnEntry(credentials, 'DELETE', entryId);

    return `Entry ${entryId} is deleted.`;
  }));

  server.registerTool('export', {
    title: 'Mail an export',
    description: 'Have Timatic build an export and mail the logged-in user a download link. Claude Code asks the user before every call. '
      + `GET /export-formats lists the export types and the period each one needs; endpoints with path ${EXPORT_MAIL_PATH} lists the parameters.`,
    inputSchema: z.object({
      parameters: z.record(z.string(), z.union([z.string(), z.number()])).describe('For example {"exportType": "...", "year": 2026, "month": 11}'),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false },
    _meta: ASKS_THE_USER,
  }, ({ parameters }) => answer((credentials) => requestForAgent(
    credentials,
    'GET',
    `${EXPORT_MAIL_PATH}?${new URLSearchParams(parameters)}`,
    undefined,
    { mayMail: true },
  )));

  return server;
});
