import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { gitRemoteUrl, normalizeGitRemote } from './config.mjs';

const PAUSE_MS = 30 * 60 * 1000;

/**
 * Lines Claude Code, T3 Code and this plugin write in the user's name.
 */
const NOT_TYPED = [
  '<', '[Request interrupted', 'This session is being continued', 'Summarise what these prompts to a coding assistant',
  '[T3 Code:', 'Update on pull request', 'Pull request #', 'You are in a side chat', 'Context handoff', 'Your response above was cut off',
];

/**
 * The text the user typed, or null for tool results, hooks, summaries and subagents.
 */
export function typedText(line) {
  if (line.type !== 'user' || line.isMeta || line.isSidechain || line.isCompactSummary) {
    return null;
  }

  const content = line.message?.content ?? '';
  const whole = typeof content === 'string'
    ? content
    : content.filter((block) => block.type === 'text').map((block) => block.text).join(' ');
  // T3 Code puts a reply to a quoted passage in the "comment" fields of a citation block.
  const [message, citations = ''] = whole.split('<assistant_citations>');
  const comments = [...citations.matchAll(/"comment": ("(?:[^"\\]|\\.)*")/g)].map(([, comment]) => JSON.parse(comment));
  const text = [message.replace(/\[assistant-quote-\d+\]/g, ''), ...comments].join(' ').replace(/\s+/g, ' ').trim();

  return text === '' || NOT_TYPED.some((start) => text.startsWith(start)) ? null : text;
}

function sessionLogs(since) {
  const projects = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');

  if (!existsSync(projects)) {
    return [];
  }

  return readdirSync(projects, { withFileTypes: true })
    .filter((folder) => folder.isDirectory())
    .flatMap(({ name }) => readdirSync(join(projects, name)).map((file) => join(projects, name, file)))
    .filter((path) => path.endsWith('.jsonl') && statSync(path).mtime >= since);
}

/**
 * What the user typed to Claude Code between two moments, and every folder Claude Code worked in
 * since the first of them.
 *
 * @returns {Promise<{prompts: Array<{at: Date, folder: string, branch: string, text: string}>, folders: Set<string>}>}
 */
export async function readSessions(from, until) {
  const prompts = new Map();
  const folders = new Set();

  for (const path of sessionLogs(from)) {
    for await (const raw of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
      let line;

      try {
        line = JSON.parse(raw);
      } catch {
        continue;
      }

      if (line?.cwd) {
        folders.add(line.cwd);
      }

      const at = new Date(line?.timestamp ?? NaN);
      const text = at >= from && at < until ? typedText(line) : null;

      if (text) {
        // A resumed session repeats the lines of the one it continues.
        prompts.set(`${at.toISOString()} ${text}`, { at, folder: line.cwd ?? '', branch: line.gitBranch ?? '', text });
      }
    }
  }

  return { prompts: [...prompts.values()].sort((a, b) => a.at - b.at), folders };
}

/**
 * Prompts in the same folder and branch that follow each other within half an hour.
 */
export function groupPrompts(prompts) {
  const open = new Map();
  const groups = [];

  for (const prompt of prompts) {
    const key = `${prompt.folder}\n${prompt.branch}`;
    let group = open.get(key);

    if (!group || prompt.at - group.prompts.at(-1).at > PAUSE_MS) {
      group = { folder: prompt.folder, branch: prompt.branch, prompts: [] };
      open.set(key, group);
      groups.push(group);
    }

    group.prompts.push(prompt);
  }

  return groups;
}

function git(folder, ...args) {
  try {
    return execFileSync('git', ['-C', folder, ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, maxBuffer: 32 * 1024 * 1024,
    }).trim();
  } catch {
    return '';
  }
}

/**
 * The repository a folder is in, or else the ones right below it: a session can run in a folder
 * that holds the checkouts of several repositories.
 */
function repositoriesOf(folder) {
  const root = git(folder, 'rev-parse', '--show-toplevel');

  return root ? [root] : readdirSync(folder).map((name) => join(folder, name)).filter((path) => existsSync(join(path, '.git')));
}

export function remoteOf(folder) {
  return existsSync(folder) ? normalizeGitRemote(gitRemoteUrl(folder) ?? '') : null;
}

/**
 * The user's own commits between two moments, in the repositories of these folders.
 *
 * @returns {Array<{at: Date, repository: string, branch: string, subject: string}>}
 */
export function readCommits(folders, from, until) {
  const roots = new Set([...folders].filter(existsSync).flatMap(repositoriesOf));
  const commits = new Map();

  for (const root of roots) {
    const email = git(root, 'config', 'user.email');

    if (email === '') {
      continue;
    }

    // Not --all: tools keep refs of their own, which hide the name of the branch.
    const log = git(root, 'log', '--branches', '--remotes', 'HEAD', '--source', '--no-merges', '--fixed-strings',
      `--author=${email}`, `--since=${from.toISOString()}`, '--format=%aI%x09%S%x09%s');

    for (const row of log.split('\n').filter(Boolean)) {
      const [authored, ref, ...subject] = row.split('\t');
      const at = new Date(authored);

      if (at >= from && at < until) {
        const commit = {
          at,
          repository: remoteOf(root) ?? root,
          branch: ref.replace(/^refs\/(heads|remotes)\//, ''),
          subject: subject.join('\t'),
        };
        // A rebase gives a commit a new hash, but keeps its date and subject.
        commits.set(`${authored} ${commit.subject}`, commits.get(`${authored} ${commit.subject}`) ?? commit);
      }
    }
  }

  return [...commits.values()].sort((a, b) => a.at - b.at);
}
