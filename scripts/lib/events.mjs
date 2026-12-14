import { join } from 'node:path';
import { request } from './api.mjs';
import { dataDir, readJson, removeFile, writeJson } from './store.mjs';

export const SOURCE_ID = 'claude_code';

export const EVENT_TYPES = {
  promptSubmitted: 'claude_prompt_submitted',
  questionAnswered: 'claude_question_answered',
};

/**
 * Timatic refuses events longer than this, and a question left open this long was not watched anyway.
 */
const MAX_DURATION_MS = 24 * 60 * 60 * 1000;

/**
 * Events that could not be delivered wait here for the next hook. Timatic keeps events for thirty
 * days, so anything older is not worth sending any more.
 */
const QUEUE_LIMIT = 500;
const QUEUE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function queuePath() {
  return join(dataDir(), 'queue.json');
}

function deliveryProblemPath() {
  return join(dataDir(), 'delivery-problem.json');
}

/**
 * @param {{eventTypeId: string, userId: number, endedAt: Date, startedAt?: ?Date, project: object, ticket?: ?string, title?: ?string, description?: ?string, remote?: ?string}} event
 */
export function buildEvent({ eventTypeId, userId, startedAt, endedAt, project, ticket, title, description, remote }) {
  const attributes = {
    sourceId: SOURCE_ID,
    eventTypeId,
    userId: String(userId),
    endedAt: endedAt.toISOString(),
  };

  if (startedAt && startedAt <= endedAt && endedAt - startedAt <= MAX_DURATION_MS) {
    attributes.startedAt = startedAt.toISOString();
  }

  if (Number.isInteger(project.customerId)) {
    attributes.customerId = String(project.customerId);
  }

  if (Number.isInteger(project.budgetId)) {
    attributes.budgetId = project.budgetId;
  }

  if (typeof project.isInternal === 'boolean') {
    attributes.isInternal = project.isInternal;
  }

  if (ticket) {
    attributes.ticketNumber = ticket;
  }

  if (title) {
    attributes.title = title.slice(0, 255);
  }

  if (description) {
    attributes.description = description;
  }

  // The remote is host/owner/name, see normalizeGitRemote.
  if (remote) {
    const [host, ...path] = remote.split('/');
    attributes.metaData = { repository: path.join('/'), host, repositoryUrl: `https://${remote}` };
  }

  return { data: { type: 'events', attributes } };
}

function isRetryable(error) {
  return error.status === 0 || error.status === 401 || error.status === 429 || error.status >= 500;
}

/**
 * Sends the event together with whatever earlier hooks could not deliver. A network error, an
 * expired or revoked token or a server error keeps an event for later, so nothing is lost while
 * the user logs in again; a 422 means Timatic will never take it, so it is dropped rather than
 * retried forever.
 *
 * @returns {Promise<{sent: number, queued: number, dropped: Array<string>, unauthorized: boolean}>}
 */
export async function sendEvents(credentials, events, now = Date.now()) {
  const queued = readJson(queuePath(), []) ?? [];
  const pending = [
    ...queued.filter((item) => now - Date.parse(item.queuedAt) < QUEUE_MAX_AGE_MS),
    ...events.map((body) => ({ body, queuedAt: new Date(now).toISOString() })),
  ];

  const remaining = [];
  const dropped = [];
  let sent = 0;
  let unreachable = false;
  let unauthorized = false;
  let lastError = null;

  for (const item of pending) {
    if (unreachable) {
      remaining.push(item);
      continue;
    }

    try {
      await request(credentials.baseUrl, '/events', { method: 'POST', token: credentials.token, body: item.body });
      sent++;
    } catch (error) {
      lastError = error.message;

      if (isRetryable(error)) {
        remaining.push(item);
        unreachable = true;
        unauthorized = error.status === 401;
      } else {
        dropped.push(error.message);
      }
    }
  }

  if (queued.length > 0 || remaining.length > 0) {
    writeJson(queuePath(), remaining.slice(-QUEUE_LIMIT));
  }

  recordDeliveryProblem(dropped.length, remaining.length, lastError);

  return { sent, queued: remaining.length, dropped, unauthorized };
}

/**
 * @returns {?{dropped: number, queued: number, error: string}}
 */
export function takeDeliveryProblem() {
  const problem = readJson(deliveryProblemPath());

  if (problem) {
    recordDeliveryProblem(-problem.dropped, problem.queued, null);
  }

  return problem;
}

function recordDeliveryProblem(newlyDropped, queued, error) {
  const previous = readJson(deliveryProblemPath());
  const dropped = (previous?.dropped ?? 0) + newlyDropped;

  if (dropped > 0 || queued > 0) {
    writeJson(deliveryProblemPath(), { dropped, queued, error: error ?? previous?.error });
  } else {
    removeFile(deliveryProblemPath());
  }
}

/**
 * Events are queued with the id of the user who made them. Whoever logs in next must not send
 * someone else's, so those are dropped.
 */
export function keepQueuedEventsOf(userId) {
  const queued = readJson(queuePath(), []) ?? [];
  const kept = queued.filter((item) => String(item.body?.data?.attributes?.userId) === String(userId));

  if (kept.length !== queued.length) {
    writeJson(queuePath(), kept);
  }
}

export function queuedCount() {
  return (readJson(queuePath(), []) ?? []).length;
}
