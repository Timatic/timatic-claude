#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import {
  fetchBudget, fetchBudgets, fetchCustomer, fetchCustomers, fetchRepositoryMapping, fetchTicket,
} from './lib/api.mjs';
import {
  bookingRulesPath, findProject, forgetCredentials, gitRemoteUrl, isDesiredTrackedRemote, loadCredentials, loadProjects, normalizeGitRemote, normalizeRemotePrefix, resolveBaseUrl, saveCredentials, saveProject,
  saveTrackedRemotePrefixes, settingsPath, trackedRemotePrefixes, workingDir,
} from './lib/config.mjs';
import { buildEvent, EVENT_TYPES, keepQueuedEventsOf, queuedCount, sendEvents, takeDeliveryProblem } from './lib/events.mjs';
import { login, logout } from './lib/oauth.mjs';
import { loadSession, pruneSessions, saveSession } from './lib/session.mjs';
import { recentPrompts, rememberPrompt, summarize, SUMMARIZING_ENV, summaryKey } from './lib/summary.mjs';
import { resolveTicket, ticketFromBranch } from './lib/ticket.mjs';
import { groupPrompts, readCommits, readSessions, remoteOf } from './lib/traces.mjs';

async function readStdin() {
  if (process.stdin.isTTY) {
    return {};
  }

  let input = '';

  for await (const chunk of process.stdin) {
    input += chunk;
  }

  try {
    return JSON.parse(input || '{}');
  } catch {
    return {};
  }
}

function requireCredentials() {
  const credentials = loadCredentials();

  if (!credentials) {
    throw new Error('Not logged in to Timatic. Run /timatic:login first.');
  }

  return credentials;
}

/**
 * Events from before the user decided whether to track a folder are held in the session, so the
 * first prompt (the one Claude answers with that question) is not lost once they say yes.
 */
const MAX_HELD_EVENTS = 20;

/**
 * Turns one hook payload into the Timatic events to send now, keeping track of the session along
 * the way. Exported for the tests; hooks reach it through `timatic.mjs hook <name>`.
 *
 * @returns {Array<object>}
 */
export function handleHook(name, input, { now = new Date(), branchTicket } = {}) {
  const sessionId = input.session_id;
  const session = loadSession(sessionId);
  const { directory, config } = findProject(input.cwd);
  const project = config ?? {};

  if (typeof input.session_title === 'string' && input.session_title.trim() !== '') {
    session.title = input.session_title.trim();
  }

  const { ticket, ticketSource } = resolveTicket(session, {
    prompt: name === 'prompt-submitted' ? input.prompt : null,
    title: session.title,
    branchTicket: branchTicket === undefined ? ticketFromBranch(input.cwd || directory, project.ticketPattern) : branchTicket,
    pattern: project.ticketPattern,
  });

  session.ticket = ticket;
  session.ticketSource = ticketSource;

  let eventTypeId = null;
  let startedAt = null;

  switch (name) {
    case 'session-start':
      break;
    case 'prompt-submitted':
      // No start: Timatic estimates the time spent writing the prompt itself.
      eventTypeId = EVENT_TYPES.promptSubmitted;
      session.recentPrompts = rememberPrompt(session.recentPrompts, input.prompt, now);
      break;
    case 'question-asked':
      session.questionsAskedAt = { ...session.questionsAskedAt, [input.tool_use_id]: now.toISOString() };
      break;
    case 'question-answered':
      eventTypeId = EVENT_TYPES.questionAnswered;
      startedAt = session.questionsAskedAt?.[input.tool_use_id] ?? null;
      delete session.questionsAskedAt?.[input.tool_use_id];
      break;
    default:
      throw new Error(`Unknown hook ${name}`);
  }

  const events = session.heldEvents ?? [];

  if (eventTypeId !== null) {
    events.push({
      eventTypeId,
      startedAt,
      endedAt: now.toISOString(),
      ticket,
      folder: basename(directory),
      remote: normalizeGitRemote(gitRemoteUrl(input.cwd || directory) ?? ''),
    });
  }

  if (config === null) {
    session.heldEvents = events.slice(-MAX_HELD_EVENTS);
    saveSession(sessionId, session);

    return [];
  }

  delete session.heldEvents;
  saveSession(sessionId, session);

  if (!config.tracked) {
    return [];
  }

  // The title may only have become known after an event was held, so it is filled in on sending.
  // Without one, describe() fills in a summary of the recent prompts just before sending.
  return events.map((event) => ({
    ...event,
    startedAt: event.startedAt ? new Date(event.startedAt) : null,
    endedAt: new Date(event.endedAt),
    project,
    description: session.title ?? null,
  }));
}

/**
 * Tells Claude, once per session, what is still to be settled, so it can ask the user or point them
 * to the right command. Anything printed here ends up in Claude's context; once all is settled it
 * stays silent.
 */
export async function sessionStartNotice(input, command = 'node "${CLAUDE_PLUGIN_ROOT}/scripts/timatic.mjs"') {
  const credentials = loadCredentials();
  const { directory, config } = findProject(input.cwd);

  if (config && !config.tracked) {
    return '';
  }

  // Choosing a customer needs Timatic, so the folder waits until the login works.
  if (!credentials) {
    return 'Timatic plugin: The user has not set up Timatic yet, so nothing is sent. Suggest running /timatic:login, which asks for their Timatic url and logs them in.';
  }

  if (credentials.rejectedAt) {
    return 'Timatic plugin: Timatic no longer accepts the login (it expired or was revoked). Events are kept and sent once the user runs /timatic:login; suggest doing so.';
  }

  // Tracking follows Timatic's repository mappings without a word; only business work without one is asked about.
  if (config !== null || await adoptRepositoryMapping(credentials, directory)
    || !isDesiredTrackedRemote(gitRemoteUrl(directory))) {
    return '';
  }

  return [
    `Timatic plugin: ${directory} holds business work, but Timatic has no customer mapped for its git remote.`,
    'Before anything else in your first reply, tell the user so and follow the timatic:track skill (invoke it with the Skill tool)',
    'to choose the customer, budget and where to save them, then carry on with their request.',
    `If the user says this work should not be tracked, run \`${command} track off\` instead.`,
  ].join(' ');
}

export function sessionStartWarning(input) {
  const { config } = findProject(input.cwd);

  if (config && !config.tracked) {
    return '';
  }

  const credentials = loadCredentials();

  if (!credentials) {
    return 'Timatic: not logged in, so nothing of this session reaches Timatic. Run /timatic:login.';
  }

  if (credentials.rejectedAt) {
    return `Timatic: the login expired; ${queuedCount()} event(s) wait until you run /timatic:login.`;
  }

  const movedFolder = Object.entries(loadProjects())
    .find(([key, project]) => project.tracked && key.startsWith('/') && !existsSync(key))?.[0];

  if (movedFolder) {
    return `Timatic: ${movedFolder} is tracked but no longer exists; run /timatic:track where it moved to.`;
  }

  const problem = takeDeliveryProblem();
  const warnings = [];

  if (problem?.dropped > 0) {
    warnings.push(`refused ${problem.dropped} event(s), which are lost`);
  }

  if (problem?.queued > 0) {
    warnings.push(`${problem.queued} event(s) wait to be delivered`);
  }

  return warnings.length ? `Timatic: ${warnings.join('; ')} (last error: ${problem.error}).` : '';
}

/**
 * A repository Timatic already maps needs no questions: its mapping is saved for the user, so it
 * also holds when Timatic cannot be reached later.
 */
async function adoptRepositoryMapping(credentials, directory) {
  const remoteUrl = gitRemoteUrl(directory);
  const mapping = remoteUrl
    ? await fetchRepositoryMapping(credentials.baseUrl, credentials.token, remoteUrl).catch(() => null)
    : null;

  if (!mapping) {
    return false;
  }

  const customer = await fetchCustomer(credentials.baseUrl, credentials.token, mapping.customerId);
  const budget = mapping.budgetId ? await fetchBudget(credentials.baseUrl, credentials.token, mapping.budgetId) : null;

  saveProject(directory, {
    tracked: true,
    customerId: customer.id,
    customerName: customer.name,
    budgetId: budget?.id ?? null,
    budgetTitle: budget?.title ?? null,
  }, 'user');

  return true;
}

/**
 * The session's own name when the user gave it one, and otherwise what the prompts of the last
 * quarter of an hour were about. A summary is remembered, so the next event with the same prompts
 * does not ask for it again.
 */
async function describe(sessionId, now = new Date()) {
  const session = loadSession(sessionId);

  if (session.title) {
    return session.title;
  }

  const prompts = recentPrompts(session.recentPrompts, now);

  if (prompts.length === 0) {
    return session.summary ?? null;
  }

  const key = summaryKey(prompts);

  if (session.summaryKey === key) {
    return session.summary;
  }

  const summary = await summarize(prompts);

  if (summary) {
    // Read again: another hook of this session may have written in the meantime.
    saveSession(sessionId, { ...loadSession(sessionId), summary, summaryKey: key });
  }

  return summary ?? session.summary ?? null;
}

async function runHook(name) {
  // The headless Claude Code that writes a summary runs this plugin's hooks too.
  if (process.env[SUMMARIZING_ENV]) {
    return;
  }

  const input = await readStdin();

  // A hook must never break the session it runs in, so every failure ends here, silently.
  try {
    const events = handleHook(name, input);

    if (name === 'session-start') {
      pruneSessions();
      const notice = await sessionStartNotice(input, `node "${process.env.CLAUDE_PLUGIN_ROOT ?? '${CLAUDE_PLUGIN_ROOT}'}/scripts/timatic.mjs"`);
      const warning = sessionStartWarning(input);

      if (notice || warning) {
        process.stdout.write(`${JSON.stringify({
          ...(warning && { systemMessage: warning }),
          ...(notice && { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: notice } }),
        })}\n`);
      }

      return;
    }

    const credentials = loadCredentials();

    if (events.length === 0 || !credentials) {
      return;
    }

    const description = await describe(input.session_id);

    const { unauthorized, dropped } = await sendEvents(credentials, events.map((event) => {
      const eventDescription = event.description ?? description;
      const folder = event.folder ?? basename(input.cwd ?? '');

      // The folder alone tells nothing apart within a day, so the title leads with what the work was.
      return buildEvent({
        ...event,
        title: eventDescription ? `${folder}: ${eventDescription}` : `Claude Code: ${folder}`,
        description: eventDescription,
        userId: credentials.user.id,
      });
    }));

    if (process.env.TIMATIC_DEBUG) {
      for (const message of dropped) {
        process.stderr.write(`timatic: dropped an event: ${message}\n`);
      }
    }

    if (unauthorized && !credentials.rejectedAt) {
      saveCredentials({ ...credentials, rejectedAt: new Date().toISOString() });
    }
  } catch (error) {
    if (process.env.TIMATIC_DEBUG) {
      process.stderr.write(`timatic: ${error.stack ?? error.message}\n`);
    }
  }
}

function announceShared(sharedPath) {
  if (sharedPath) {
    console.log(`Saved in ${sharedPath}; commit it so your team books this repository the same way.`);
  }
}

function clock(date) {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/**
 * Why Timatic may not have what was typed in a folder.
 */
function trackingOf(folder) {
  const { config } = findProject(folder);

  if (!config) {
    return 'not set up';
  }

  return config.tracked ? `tracked: ${config.customerName ?? 'no customer'}` : 'not tracked';
}

function argument(args, flag) {
  const index = args.indexOf(flag);

  return index === -1 ? undefined : args[index + 1];
}

const commands = {
  async login([url]) {
    const baseUrl = resolveBaseUrl(url);

    if (!baseUrl) {
      throw new Error('Not logged in yet: no Timatic url is known. Ask the user which url they open Timatic at, then run this again as: login <url>');
    }

    const credentials = await login(baseUrl);
    saveCredentials(credentials);
    console.log(`Logged in to ${baseUrl} as ${credentials.user.fullName} <${credentials.user.email}>.`);

    keepQueuedEventsOf(credentials.user.id);
    const { sent } = await sendEvents(credentials, []);

    if (sent > 0) {
      console.log(`Delivered ${sent} event(s) that were waiting.`);
    }

    const notice = await sessionStartNotice({}, `node "${process.argv[1]}"`);

    if (notice) {
      console.log(notice);
    }
  },

  async logout() {
    const credentials = loadCredentials();

    if (credentials) {
      await logout(credentials).catch(() => {});
    }

    forgetCredentials();
    console.log('Logged out of Timatic.');
  },

  async customers(args) {
    const credentials = requireCredentials();
    const search = args.join(' ').trim().toLowerCase();
    const customers = (await fetchCustomers(credentials.baseUrl, credentials.token))
      .filter((customer) => customer.name.toLowerCase().includes(search));

    if (customers.length === 0) {
      console.log(search ? `No customer matches "${search}".` : 'No customers found.');

      return;
    }

    for (const customer of customers) {
      console.log(`${customer.id}\t${customer.name}`);
    }
  },

  async 'set-customer'(args) {
    const credentials = requireCredentials();
    const customerId = Number(args[0]);
    const scope = argument(args, '--scope') ?? 'user';

    if (!Number.isInteger(customerId) || customerId <= 0 || !['repo', 'user'].includes(scope)) {
      throw new Error('Usage: set-customer <customer id> [--scope repo|user]');
    }

    const customer = await fetchCustomer(credentials.baseUrl, credentials.token, customerId);
    const directory = workingDir();

    const previous = findProject(directory).config;
    // A budget belongs to one customer, so it does not survive a change of customer.
    const budget = previous?.customerId === customer.id
      ? { budgetId: previous.budgetId ?? null, budgetTitle: previous.budgetTitle ?? null }
      : { budgetId: null, budgetTitle: null };

    const sharedPath = saveProject(directory, { tracked: true, customerId: customer.id, customerName: customer.name, ...budget }, scope);
    console.log(`Timatic now tracks ${directory} on ${customer.name} (#${customer.id}).`);
    announceShared(sharedPath);
  },

  /**
   * What the ticket of the git branch (or the one given) is mapped to in Timatic, so Claude can
   * propose it when the user sets up a folder.
   */
  async suggest(args) {
    const credentials = requireCredentials();
    const remoteUrl = args[0] ? null : gitRemoteUrl(workingDir());
    const repositoryMapping = remoteUrl && await fetchRepositoryMapping(credentials.baseUrl, credentials.token, remoteUrl);

    if (repositoryMapping) {
      const customer = await fetchCustomer(credentials.baseUrl, credentials.token, repositoryMapping.customerId);
      const budget = repositoryMapping.budgetId
        ? await fetchBudget(credentials.baseUrl, credentials.token, repositoryMapping.budgetId)
        : null;

      console.log(`Repository ${remoteUrl} is mapped to customer ${customer.name} (#${customer.id})${
        budget ? ` and budget ${budget.title} (#${budget.id})` : ', without a budget'}.`);

      return;
    }

    const key = args[0]?.toUpperCase() ?? ticketFromBranch(workingDir(), findProject().config?.ticketPattern);

    if (!key) {
      console.log('No ticket in the git branch, so there is nothing to suggest.');

      return;
    }

    const ticket = await fetchTicket(credentials.baseUrl, credentials.token, key);

    if (ticket === null) {
      console.log(`Timatic does not know ticket ${key}.`);

      return;
    }

    if (!Number.isInteger(ticket.customerId)) {
      console.log(`Ticket ${key} (${ticket.title}) is not mapped to a customer in Timatic.`);

      return;
    }

    const customer = await fetchCustomer(credentials.baseUrl, credentials.token, ticket.customerId);
    const budget = Number.isInteger(ticket.budgetId)
      ? await fetchBudget(credentials.baseUrl, credentials.token, ticket.budgetId)
      : null;

    console.log(`Ticket ${key} (${ticket.title}) is mapped to customer ${customer.name} (#${customer.id})${
      budget ? ` and budget ${budget.title} (#${budget.id})` : ', without a budget'}.`);
  },

  async budgets() {
    const credentials = requireCredentials();
    const { config } = findProject();

    if (!Number.isInteger(config?.customerId)) {
      throw new Error('Choose a customer for this folder first, with /timatic:track.');
    }

    const budgets = await fetchBudgets(credentials.baseUrl, credentials.token, config.customerId);

    if (budgets.length === 0) {
      console.log(`${config.customerName ?? 'This customer'} has no open budgets.`);

      return;
    }

    for (const budget of budgets) {
      console.log(`${budget.id}\t${budget.title}`);
    }
  },

  async 'set-budget'(args) {
    const credentials = requireCredentials();
    const directory = workingDir();
    const { config } = findProject(directory);

    if (!Number.isInteger(config?.customerId)) {
      throw new Error('Choose a customer for this folder first, with /timatic:track.');
    }

    if (args[0] === 'none') {
      const sharedPath = saveProject(directory, { ...config, budgetId: null, budgetTitle: null });
      console.log(`Work in ${directory} is no longer booked on a specific budget.`);
      announceShared(sharedPath);

      return;
    }

    const budgetId = Number(args[0]);

    if (!Number.isInteger(budgetId) || budgetId <= 0) {
      throw new Error('Usage: set-budget <budget id|none>');
    }

    const budget = await fetchBudget(credentials.baseUrl, credentials.token, budgetId);

    if (budget.customerId !== config.customerId) {
      throw new Error(`Budget #${budget.id} does not belong to ${config.customerName ?? `customer #${config.customerId}`}.`);
    }

    const sharedPath = saveProject(directory, { ...config, budgetId: budget.id, budgetTitle: budget.title });
    console.log(`Work in ${directory} is now booked on budget ${budget.title} (#${budget.id}).`);
    announceShared(sharedPath);
  },

  /**
   * The git remote prefixes of business work, which Claude asks a customer for when Timatic maps none.
   */
  async 'tracked-prefixes'([action, prefixArgument]) {
    const prefixes = trackedRemotePrefixes();
    const prefix = prefixArgument ? normalizeRemotePrefix(prefixArgument) : '';

    if (action === undefined || action === 'list') {
      console.log(prefixes.length ? prefixes.join('\n') : 'No tracked git remote prefixes.');

      return;
    }

    if (!['add', 'remove'].includes(action) || prefix === '') {
      throw new Error('Usage: tracked-prefixes [list|add <prefix>|remove <prefix>]');
    }

    const others = prefixes.filter((existing) => normalizeRemotePrefix(existing) !== prefix);
    saveTrackedRemotePrefixes(action === 'add' ? [...others, prefix] : others);
    console.log(action === 'add'
      ? `Business work under ${prefix} is now asked a customer for when Timatic maps none (${settingsPath()}).`
      : `${prefix} is no longer a tracked git remote prefix (${settingsPath()}).`);
  },

  async 'booking-rules'() {
    const path = bookingRulesPath();
    console.log(existsSync(path) ? `${path}\n\n${readFileSync(path, 'utf8').trim()}` : `No booking rules yet. Save them in ${path}`);
  },

  /**
   * What was done on this computer on one day, in local time, to explain hours Timatic has no suggestion for.
   */
  async traces([day = '']) {
    const from = new Date(`${day}T00:00:00`);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(from.getTime())) {
      throw new Error('Usage: traces <yyyy-mm-dd>');
    }

    const until = new Date(from);
    until.setDate(until.getDate() + 1);
    // It would make every folder look like the one this session runs in.
    delete process.env.CLAUDE_PROJECT_DIR;

    const { prompts, folders } = await readSessions(from, until);
    const commits = readCommits(folders, from, until);
    console.log(`# Prompts typed to Claude Code on ${day}: ${prompts.length}`);

    for (const group of groupPrompts(prompts)) {
      const [first, last] = [group.prompts[0], group.prompts.at(-1)];
      console.log(`${clock(first.at)}-${clock(last.at)}  ${remoteOf(group.folder) ?? group.folder}  [${group.branch}]  ${group.prompts.length}x  (${trackingOf(group.folder)})`);
      group.prompts.forEach(({ at, text }) => console.log(`    ${clock(at)} ${text.slice(0, 110)}`));
    }

    console.log(`\n# Own commits on ${day}: ${commits.length}`);
    commits.forEach(({ at, repository, branch, subject }) => console.log(`${clock(at)}  ${repository}  [${branch}]  ${subject.slice(0, 120)}`));
  },

  async track(args) {
    const directory = workingDir();

    if (!['on', 'off'].includes(args[0])) {
      throw new Error('Usage: track <on|off>');
    }

    saveProject(directory, { tracked: args[0] === 'on' });
    console.log(args[0] === 'on'
      ? `Timatic tracks ${directory}, without a customer yet. Choose one with /timatic:track.`
      : `Timatic no longer tracks ${directory}; nothing from here is sent. Undo with /timatic:track on.`);
  },
};

async function main([command, ...args]) {
  if (command === 'hook') {
    await runHook(args[0]);

    return;
  }

  if (!commands[command]) {
    console.error(`Usage: timatic.mjs <${Object.keys(commands).join('|')}>`);
    process.exitCode = 2;

    return;
  }

  try {
    await commands[command](args);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

if (process.argv[1]?.endsWith('timatic.mjs')) {
  await main(process.argv.slice(2));
}
