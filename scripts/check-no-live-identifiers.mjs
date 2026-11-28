#!/usr/bin/env node
/**
 * Preflight: reject live AWS identifiers and obvious secrets in tracked files.
 *
 * Input is `git ls-files` (or the staged set with `--staged`). Lockfiles, *.snap,
 * binary extensions, .git-blame-ignore-revs and the allowlist file itself are skipped.
 *
 * Patterns:
 *   account-id   bare 12-digit run, not adjacent to a hex character (so digits
 *                inside SHA-256 / commit hashes are ignored) and not the final
 *                group of a UUID (8-4-4-4-12)
 *   arn-account  arn:aws...:<12-digit account>:
 *   access-key   AKIA / ASIA access key id
 *   private-key  -----BEGIN ... PRIVATE KEY-----
 *   secret-key   aws_secret_access_key = <20+ chars of [A-Za-z0-9/+=_-]>; code
 *                expressions and references (calls, $VAR, <placeholder>) are not secrets
 *
 * Exceptions live in scripts/live-identifiers.allowlist.json as
 * { "value" | "pathGlob", "reason" } entries. A `value` entry suppresses a match
 * whose token equals it; a `pathGlob` entry suppresses matches in matching files;
 * an entry with both requires both. Matched tokens are masked in the output so the
 * log itself does not become a leak.
 *
 * Usage: node scripts/check-no-live-identifiers.mjs [--staged] [--allowlist <file>] [--show-values]
 * `--show-values` prints unmasked tokens for local triage only; do not use it in CI logs.
 * Exit:  0 clean, 1 findings, 2 usage/config error or nothing scanned.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ALLOWLIST = fileURLToPath(
  new URL('./live-identifiers.allowlist.json', import.meta.url),
);

// Order matters: when two patterns hit the same token, the first one reports it.
const PATTERNS = [
  { kind: 'arn-account', regex: /arn:aws[a-z-]*:[^:]*:[^:]*:(\d{12}):/dg, group: 1 },
  {
    kind: 'account-id',
    regex: /(?<![a-f0-9])(?<![0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-)\d{12}(?![a-f0-9])/dg,
    group: 0,
  },
  { kind: 'access-key', regex: /(?<![A-Z0-9])(AKIA|ASIA)[0-9A-Z]{16}(?![A-Z0-9])/dg, group: 0 },
  { kind: 'private-key', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/dg, group: 0 },
  { kind: 'secret-key', regex: /aws_secret_access_key\s*[=:]\s*(\S{20,})/dgi, group: 1 },
];

const SKIP_BASENAMES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'Pipfile.lock',
  '.git-blame-ignore-revs',
  // The allowlist names the ids it exempts; it is reviewed as the exception registry.
  'live-identifiers.allowlist.json',
]);
const SKIP_EXTENSIONS = new Set([
  '.lock', '.snap',
  '.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp', '.bmp', '.pdf',
  '.zip', '.gz', '.tgz', '.tar', '.jar', '.whl', '.so', '.dylib', '.exe',
  '.woff', '.woff2', '.ttf', '.eot', '.otf', '.mp3', '.mp4', '.mov',
]);

function usage(message) {
  if (message) process.stderr.write(`${message}\n`);
  process.stderr.write(
    'Usage: node scripts/check-no-live-identifiers.mjs [--staged] [--allowlist <file>] [--show-values]\n',
  );
  process.exit(2);
}

function parseArgs(argv) {
  const options = { staged: false, allowlist: DEFAULT_ALLOWLIST, showValues: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--staged') {
      options.staged = true;
    } else if (arg === '--show-values') {
      options.showValues = true;
    } else if (arg === '--allowlist') {
      i += 1;
      if (!argv[i]) usage('--allowlist needs a file path');
      options.allowlist = argv[i];
    } else {
      usage(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function globToRegExp(glob) {
  let source = '';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === '*' && glob[i + 1] === '*') {
      source += '.*';
      i += 1;
      if (glob[i + 1] === '/') i += 1;
    } else if (ch === '*') {
      source += '[^/]*';
    } else if (ch === '?') {
      source += '[^/]';
    } else {
      source += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}$`);
}

function loadAllowlist(file) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    process.stderr.write(`Cannot read allowlist ${file}: ${err.message}\n`);
    process.exit(2);
  }
  const entries = Array.isArray(parsed?.entries) ? parsed.entries : null;
  if (!entries) usage(`Allowlist ${file} must be an object with an "entries" array`);
  return entries.map((entry, index) => {
    const hasValue = typeof entry.value === 'string' && entry.value !== '';
    const hasGlob = typeof entry.pathGlob === 'string' && entry.pathGlob !== '';
    if (!hasValue && !hasGlob) usage(`Allowlist entry ${index} needs "value" or "pathGlob"`);
    if (typeof entry.reason !== 'string' || entry.reason.trim() === '') {
      usage(`Allowlist entry ${index} needs a non-empty "reason"`);
    }
    return {
      value: hasValue ? entry.value : undefined,
      pathRegExp: hasGlob ? globToRegExp(entry.pathGlob) : undefined,
    };
  });
}

function isAllowed(entries, path, token) {
  return entries.some(
    (entry) =>
      (entry.value === undefined || entry.value === token) &&
      (entry.pathRegExp === undefined || entry.pathRegExp.test(path)),
  );
}

function git(args, root) {
  return execFileSync('git', args, { cwd: root, maxBuffer: 256 * 1024 * 1024 });
}

function listFiles(staged, root) {
  const args = staged
    ? ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']
    : ['ls-files', '-z'];
  return git(args, root).toString('utf8').split('\0').filter(Boolean);
}

function shouldSkip(path) {
  const name = basename(path);
  return SKIP_BASENAMES.has(name) || SKIP_EXTENSIONS.has(extname(name).toLowerCase());
}

function readContent(path, staged, root) {
  try {
    return staged ? git(['show', `:${path}`], root) : readFileSync(`${root}/${path}`);
  } catch (err) {
    // Deleted-but-tracked files and submodule entries have no readable content.
    process.stderr.write(`warning: skipped ${path}: ${err.code ?? err.message.split('\n')[0]}\n`);
    return null;
  }
}

function cleanSecret(raw) {
  return raw.replace(/^["'`]+/, '').replace(/["'`,;)}\]]+$/, '');
}

function looksLikeSecret(value) {
  return /^[A-Za-z0-9/+=_-]{20,}$/.test(value);
}

function mask(kind, token) {
  if (kind === 'secret-key') return 'aws_secret_access_key=[redacted]';
  if (kind === 'private-key') return token;
  if (kind === 'access-key') return `${token.slice(0, 4)}${'*'.repeat(token.length - 8)}${token.slice(-4)}`;
  return `${'*'.repeat(token.length - 4)}${token.slice(-4)}`;
}

function scanContent(path, text, entries, showValues) {
  const findings = [];
  const seen = new Set();
  const lines = text.split('\n');
  lines.forEach((line, lineIndex) => {
    for (const { kind, regex, group } of PATTERNS) {
      for (const match of line.matchAll(regex)) {
        let token = match[group];
        const start = match.indices[group][0];
        if (kind === 'secret-key') {
          token = cleanSecret(token);
          if (!looksLikeSecret(token)) continue;
        }
        const key = `${lineIndex}:${start}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (isAllowed(entries, path, token)) continue;
        findings.push({ path, line: lineIndex + 1, kind, shown: showValues ? token : mask(kind, token) });
      }
    }
  });
  return findings;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const entries = loadAllowlist(options.allowlist);

  let root;
  try {
    root = git(['rev-parse', '--show-toplevel'], process.cwd()).toString('utf8').trim();
  } catch (err) {
    process.stderr.write(`Not inside a git work tree: ${err.message.split('\n')[0]}\n`);
    process.exit(2);
  }

  const candidates = listFiles(options.staged, root).filter((path) => !shouldSkip(path));
  const findings = [];
  let scanned = 0;
  for (const path of candidates) {
    const buffer = readContent(path, options.staged, root);
    if (buffer === null || buffer.includes(0)) continue;
    scanned += 1;
    findings.push(...scanContent(path, buffer.toString('utf8'), entries, options.showValues));
  }

  if (scanned === 0 && !options.staged) {
    process.stderr.write('check-no-live-identifiers: nothing was scanned (empty file list).\n');
    process.exit(2);
  }

  if (findings.length > 0) {
    for (const f of findings) process.stderr.write(`${f.path}:${f.line}: [${f.kind}] ${f.shown}\n`);
    process.stderr.write(
      `\n${findings.length} live identifier/secret candidate(s) in ${scanned} scanned file(s).\n` +
        'Remove them, or add a precise entry with a reason to scripts/live-identifiers.allowlist.json\n' +
        '(only for synthetic ids or false positives, never for a real identifier).\n',
    );
    process.exit(1);
  }

  process.stdout.write(`check-no-live-identifiers: ok (${scanned} files scanned).\n`);
}

main();
