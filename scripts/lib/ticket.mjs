import { execFileSync } from 'node:child_process';

/**
 * Jira style keys: a project key of capitals and digits, a dash and a number.
 */
export const DEFAULT_TICKET_PATTERN = '\\b[A-Z][A-Z0-9]{1,9}-[0-9]{1,7}\\b';

/**
 * Things that look like a ticket key but are standards, encodings and hashes.
 */
const NOT_A_TICKET = /^(UTF|UCS|ISO|SHA|MD|RFC|CVE|PEP|PSR|HTTP|TLS|SSL|ES|ECMA|IEEE|AES|RSA|X|COVID|GPT|WCAG|BS|EN|NEN|IEC|H|E|V)-/;

function compile(pattern) {
  try {
    return new RegExp(pattern || DEFAULT_TICKET_PATTERN, 'g');
  } catch {
    return new RegExp(DEFAULT_TICKET_PATTERN, 'g');
  }
}

/**
 * The last ticket mentioned in a text, since a prompt that names several usually ends on the one
 * being worked on ("like in ABC-1, but for ABC-2").
 */
export function findTicket(text, pattern) {
  if (typeof text !== 'string' || text === '') {
    return null;
  }

  const matches = [...text.matchAll(compile(pattern))]
    .map((match) => match[0])
    .filter((key) => !NOT_A_TICKET.test(key));

  return matches.at(-1) ?? null;
}

/**
 * Branches are commonly named after their ticket, as in feature/ABC-123-short-title, and often in
 * lower case. The key starts a part of the name, so words and versions further on
 * (laravel-api-foundation-3, release-6.0.1) are not taken for one.
 */
export function ticketInBranch(branch, pattern) {
  if (typeof branch !== 'string') {
    return null;
  }

  const keyStartingAPart = new RegExp(`(?:^|/)(${compile(pattern).source})(?=[-_/]|$)`, 'g');

  return [...branch.toUpperCase().matchAll(keyStartingAPart)]
    .map((match) => match[1])
    .find((key) => !NOT_A_TICKET.test(key)) ?? null;
}

/**
 * A detached head has no branch to read.
 */
export function ticketFromBranch(cwd, pattern) {
  try {
    const branch = execFileSync('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }).trim();

    return ticketInBranch(branch, pattern);
  } catch {
    return null;
  }
}

/**
 * Text that came along with a prompt but was not typed by the user: messages from other agents,
 * task notifications and quoted assistant answers. A ticket in there is context, not the work.
 */
const NOT_TYPED = /<(agent-message|task-notification|assistant_citations|t3_context)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/g;

const SENT_BY_AGENT = [
  /^\[T3 Code: /,
  /^<scheduled-task\b/,
  /^Update on pull request #\d+ \(\S+\), which T3 Code is watching/,
  /^Pull request #\d+ \(\S+\) was .*T3 Code stopped watching/,
  /^Continue where you left off\. Your last turn was cut short/,
];

export function isSentByAgent(prompt) {
  const opening = typeof prompt === 'string' ? prompt.trimStart() : '';

  return SENT_BY_AGENT.some((pattern) => pattern.test(opening)) || (opening !== '' && opening.replace(NOT_TYPED, '').trim() === '');
}

export function typedText(prompt) {
  if (typeof prompt !== 'string' || isSentByAgent(prompt)) {
    return '';
  }

  return prompt.replace(NOT_TYPED, '');
}

const BRANCH_COMMAND = /\bgit\b[^\n;&|]*?\b(switch|checkout|worktree\s+add)\b([^\n;&|]*)/g;

/**
 * The ticket of the last branch or worktree a shell command switches to. Only the branch name is
 * read, case insensitively, and one kept in a variable is looked up where the command sets it.
 */
export function ticketFromGitCommand(command, pattern) {
  if (typeof command !== 'string') {
    return null;
  }

  const tickets = [...command.matchAll(BRANCH_COMMAND)].map(([, action, rest]) => {
    const args = rest.trim().split(/\s+/).map((arg) => arg.replace(/^["']|["']$/g, ''));
    const flag = args.findIndex((arg) => /^-[bcBC]$/.test(arg));
    const positional = args.filter((arg) => !arg.startsWith('-'));
    const branch = flag !== -1 ? args[flag + 1] : positional[action.startsWith('worktree') ? 1 : 0];
    const variable = branch?.match(/^\$\{?(\w+)\}?$/)?.[1];
    const name = variable ? command.match(new RegExp(`\\b${variable}=["']?([^\\s"';&|]+)`))?.[1] : branch;

    return ticketInBranch(name, pattern);
  });

  return tickets.filter(Boolean).at(-1) ?? null;
}
