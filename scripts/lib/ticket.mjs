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
 * lower case, so the key is matched case insensitively. A detached head has no branch to read.
 */
export function ticketFromBranch(cwd, pattern) {
  try {
    const branch = execFileSync('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }).trim();

    return findTicket(branch.toUpperCase(), pattern);
  } catch {
    return null;
  }
}

/**
 * Text that came along with a prompt but was not typed by the user: messages from other agents,
 * task notifications and quoted assistant answers. A ticket in there is context, not the work.
 */
const NOT_TYPED = /<(agent-message|task-notification|assistant_citations|t3_context)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/g;

export function typedText(prompt) {
  if (typeof prompt !== 'string' || prompt.startsWith('[T3 Code: the agent')) {
    return '';
  }

  return prompt.replace(NOT_TYPED, '');
}

const BRANCH_COMMAND = /\bgit\b[^\n;&|]*?\b(?:switch|checkout|worktree\s+add)\b[^\n;&|]*/g;

/**
 * The ticket of a branch or worktree a shell command switches to. Only the text up to that git
 * command counts, so a branch name kept in a variable still does, and a later commit message not.
 */
export function ticketFromGitCommand(command, pattern) {
  const last = typeof command === 'string' ? [...command.matchAll(BRANCH_COMMAND)].at(-1) : undefined;

  return last ? findTicket(command.slice(0, last.index + last[0].length).toUpperCase(), pattern) : null;
}
