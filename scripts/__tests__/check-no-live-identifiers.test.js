/**
 * Tests for scripts/check-no-live-identifiers.mjs.
 *
 * Each test builds a throwaway git repository under os.tmpdir() (TMPDIR is
 * honoured), runs the script as a CLI with that repo as cwd, and asserts on the
 * exit code and output. Fixture values are assembled from fragments so this file
 * itself never contains a live-looking identifier.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.resolve(__dirname, '..', 'check-no-live-identifiers.mjs');
const GIT_IDENTITY = ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false'];

const LIVE_ACCOUNT = ['4815', '1623', '4210'].join('');
const OTHER_ACCOUNT = ['7351', '8264', '0913'].join('');
const ACCESS_KEY = ['AKIA', 'ZZ1234567890ABCD'].join('');
const PRIVATE_KEY_HEADER = ['-----BEGIN RSA ', 'PRIVATE KEY-----'].join('');
const SECRET_VALUE = 'qZ8vK2mN5pR7tW9xB3cD6fH1jL4nQ0sU';

let repo;

function git(args) {
  const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
}

function writeFile(relativePath, content) {
  const target = path.join(repo, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function track(files) {
  for (const [relativePath, content] of Object.entries(files)) writeFile(relativePath, content);
  git(['add', '--', ...Object.keys(files)]);
}

function run(args = []) {
  const result = spawnSync('node', [SCRIPT, ...args], { cwd: repo, encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function writeAllowlist(entries) {
  const file = path.join(repo, '..', `${path.basename(repo)}-allowlist.json`);
  fs.writeFileSync(file, JSON.stringify({ entries }));
  return file;
}

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'live-identifiers-'));
  git(['init', '--quiet']);
});

afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(`${repo}-allowlist.json`, { force: true });
});

describe('check-no-live-identifiers', () => {
  test('flags a real-looking account id with file:line and exits 1', () => {
    track({ 'src/a.ts': `const ok = 1;\nconst account = "${LIVE_ACCOUNT}";\n` });
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('src/a.ts:2: [account-id]');
  });

  test('masks the matched id so the log does not leak it', () => {
    track({ 'src/a.ts': `const account = "${LIVE_ACCOUNT}";\n` });
    const result = run();
    expect(result.stderr).not.toContain(LIVE_ACCOUNT);
    expect(result.stderr).toContain(`********${LIVE_ACCOUNT.slice(-4)}`);
  });

  test('flags an ARN with a non-placeholder account exactly once', () => {
    track({ 'infra/policy.json': `{"Resource": "arn:aws:iam::${LIVE_ACCOUNT}:role/Deploy"}\n` });
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('infra/policy.json:1: [arn-account]');
    expect(result.stderr.match(/infra\/policy\.json:1:/g)).toHaveLength(1);
  });

  test('flags an AKIA access key id', () => {
    track({ 'config/env.txt': `KEY=${ACCESS_KEY}\n` });
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('config/env.txt:1: [access-key]');
  });

  test('flags a private key block', () => {
    track({ 'certs/id.pem': `${PRIVATE_KEY_HEADER}\nabc\n` });
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('certs/id.pem:1: [private-key]');
  });

  test('flags an aws_secret_access_key assignment and redacts the value', () => {
    track({ 'creds.ini': `aws_secret_access_key = ${SECRET_VALUE}\n` });
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('creds.ini:1: [secret-key]');
    expect(result.stderr).not.toContain(SECRET_VALUE);
  });

  test('does not flag a secret key assignment that reads from a call or variable', () => {
    track({
      'src/session.py': 'aws_secret_access_key=credentials.get("secretAccessKey")\n',
      'ci.sh': 'aws_secret_access_key=${AWS_SECRET_ACCESS_KEY_FROM_VAULT_LOOKUP}\n',
    });
    expect(run().status).toBe(0);
  });

  test('passes placeholder and documentation identifiers from the seeded allowlist', () => {
    track({
      'docs/example.md': [
        'account 000000000000',
        'account 123456789012',
        'arn:aws:s3:::bucket and arn:aws:iam::123456789012:root',
        'key AKIAIOSFODNN7EXAMPLE',
        'synthetic 111122223333 and 222233334444',
      ].join('\n'),
    });
    const result = run();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  test.each([
    ['a hex letter on both sides', `e3b0c44298fc1c14a${OTHER_ACCOUNT}b27ae41e4649b934ca495991b7852b855`],
    ['a hex letter on the left only', `e3b0c44298fc1c14a${OTHER_ACCOUNT}`],
    ['a hex letter on the right only', `${OTHER_ACCOUNT}b27ae41e4649b934ca495991b7852b855`],
  ])('ignores a 12-digit run inside a hash with %s', (_label, sha) => {
    track({ 'src/hash.ts': `export const templateHash = "${sha}";\n` });
    const result = run();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  test('ignores the final group of a UUID', () => {
    track({ 'src/ids.ts': `const id = "550e8400-e29b-41d4-a716-${OTHER_ACCOUNT}";\n` });
    expect(run().status).toBe(0);
  });

  test('still flags a 12-digit run delimited by hyphens in a bucket-style name', () => {
    track({ 'src/bucket.ts': `const bucket = "citadel-${LIVE_ACCOUNT}-us-east-1";\n` });
    expect(run().status).toBe(1);
  });

  test('ignores a path covered by an allowlist pathGlob', () => {
    track({ 'fixtures/legacy/data.txt': `account ${LIVE_ACCOUNT}\n` });
    const allowlist = writeAllowlist([{ pathGlob: 'fixtures/legacy/**', reason: 'fixture directory' }]);
    expect(run(['--allowlist', allowlist]).status).toBe(0);
  });

  test('a value-scoped allowlist entry does not hide the same id elsewhere', () => {
    track({ 'a/ok.txt': `x ${LIVE_ACCOUNT}\n`, 'b/bad.txt': `x ${LIVE_ACCOUNT}\n` });
    const allowlist = writeAllowlist([{ value: LIVE_ACCOUNT, pathGlob: 'a/*.txt', reason: 'scoped' }]);
    const result = run(['--allowlist', allowlist]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('b/bad.txt:1:');
    expect(result.stderr).not.toContain('a/ok.txt');
  });

  test('skips lockfiles, snapshots, binary extensions and .git-blame-ignore-revs', () => {
    track({
      'package-lock.json': `{"id": "${LIVE_ACCOUNT}"}\n`,
      'src/__snapshots__/a.snap': `exports[\`x\`] = "${LIVE_ACCOUNT}";\n`,
      'assets/logo.png': `${LIVE_ACCOUNT}\n`,
      '.git-blame-ignore-revs': `${LIVE_ACCOUNT}\n`,
      'clean.ts': 'export const a = 1;\n',
    });
    const result = run();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  test('does not scan the allowlist file that names the exempted ids', () => {
    track({
      'scripts/live-identifiers.allowlist.json': `{"entries":[{"value":"${LIVE_ACCOUNT}","reason":"fixture"}]}\n`,
      'clean.ts': 'export const a = 1;\n',
    });
    expect(run().status).toBe(0);
  });

  test('rejects an allowlist entry without a reason', () => {
    track({ 'clean.ts': 'export const a = 1;\n' });
    const allowlist = writeAllowlist([{ value: LIVE_ACCOUNT }]);
    const result = run(['--allowlist', allowlist]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('reason');
  });

  test('exits 2 when no tracked files exist instead of passing vacuously', () => {
    expect(run().status).toBe(2);
  });

  test('--staged scans only staged files', () => {
    track({ 'old.ts': `const legacy = "${LIVE_ACCOUNT}";\n` });
    git([...GIT_IDENTITY, 'commit', '--quiet', '-m', 'base']);
    track({ 'new.ts': 'export const a = 1;\n' });
    expect(run(['--staged']).status).toBe(0);
    expect(run().status).toBe(1);

    track({ 'new.ts': `export const a = "${OTHER_ACCOUNT}";\n` });
    const result = run(['--staged']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('new.ts:1: [account-id]');
    expect(result.stderr).not.toContain('old.ts');
  });

  test('--staged reads the staged content, not the working tree', () => {
    track({ 'new.ts': `const a = "${OTHER_ACCOUNT}";\n` });
    writeFile('new.ts', 'const a = 1;\n');
    expect(run(['--staged']).status).toBe(1);
  });
});
