#!/usr/bin/env node
/**
 * verify-doc-claims.js
 *
 * Cross-checks factual claims in README.md and docs/ against the actual
 * source of truth in the codebase, so the two can never silently drift apart
 * again:
 *
 *   1. The list of deployed CDK stacks (README's "Deployed as focused CDK
 *      stacks: ..." sentence) vs. the stack files under backend/lib/*-stack.ts
 *      that are actually instantiated in backend/bin/app.ts.
 *   2. The data store adapter count ("N Data Store Adapters", "N datastore
 *      types", "Datastore Adapters (N)") in README.md and docs/*.md vs. the
 *      number of entries registered in ADAPTER_MAP in
 *      backend/src/lambda/adapters/registry.ts.
 *   3. The integration type count ("N Integration Types", "N integration
 *      adapters", "Integration Adapters (N)") in README.md and docs/*.md vs.
 *      the number of connector specs in BACKEND_CONNECTOR_REGISTRY
 *      (backend/src/utils/connector-registry.ts), and that the README names
 *      every IntegrationType enum value (backend/src/schema/schema.graphql)
 *      that has no connector spec, so an enum-only type is never presented as
 *      a working connector.
 *   4. The alarm count: the `alarmName` entries of backend/lib/telemetry-stack.ts
 *      vs. "dashboard and N alarms" in README.md and the `## Alarms (N` heading
 *      of docs/OBSERVABILITY.md.
 *   5. The resolver count: the `*-resolver.ts` files in backend/src/lambda vs.
 *      the count in backend/README.md, and no "N+ resolvers" claim above it.
 *   6. Toolchain versions: every "Python 3.NN" and "Node.js NN" in README.md,
 *      backend/README.md and docs/*.md vs. the Lambda runtimes in
 *      backend/lib/runtime-constants.ts.
 *   7. Register citations: every `path:line` citation in docs/RISK_REGISTER.md
 *      names an existing file and a line range inside it.
 *   8. Runbook environment variables: every UPPER_SNAKE variable
 *      docs/GOVERNANCE_ROLLOUT_RUNBOOK.md names is mentioned by some source file
 *      under backend/ or arbiter/, unless the runbook marks it retired.
 *   9. Runbook freshness: every runbook carries a "Last verified against code:
 *      YYYY-MM-DD" line with a real, non-future date, and every repository path
 *      it cites exists.
 *
 * Each check is a pure function over source text (exported for
 * scripts/__tests__/verify-doc-claims.test.js).
 *
 * Exit codes:
 *   0 - the claims match the codebase.
 *   1 - a mismatch was found; a diff-style message is printed to stderr.
 *
 * Zero new dependencies: uses only Node's built-in `fs`/`path`.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');

function readFileOrDie(filePath, label) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    console.error(`ERROR: could not read ${label} at ${filePath}: ${err.message}`);
    process.exit(1);
  }
  return '';
}

// ---------------------------------------------------------------------------
// Pure parsing helpers (no I/O)
// ---------------------------------------------------------------------------

/**
 * Extracts the set of stack short-names (e.g. "backend", "services") that
 * are actually instantiated in backend/bin/app.ts, by matching
 * `new XyzStack(app, ...)` calls against the *-stack.ts files present in
 * backend/lib/. Using the app.ts instantiations (not just the file list)
 * ensures we only count stacks that are actually wired into the app, not
 * dead/unused stack classes sitting in lib/.
 */
function deployedStackNames(appTsSource, libFileNames) {
  const deployed = [];
  for (const fileName of libFileNames.filter((f) => /-stack\.ts$/.test(f))) {
    const shortName = fileName.replace(/-stack\.ts$/, '');
    // PascalCase class name convention: services-stack.ts -> ServicesStack
    const className = `${shortName
      .split('-')
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join('')}Stack`;
    if (new RegExp(`new\\s+${className}\\s*\\(`).test(appTsSource)) {
      deployed.push(shortName);
    }
  }
  return deployed.sort();
}

/**
 * Counts the number of adapter entries registered in ADAPTER_MAP by parsing
 * the object literal passed to Object.assign(ADAPTER_MAP, { ... }) and
 * counting top-level `KEY: new SomeAdapter(...)` entries (ignoring comment
 * lines). Throws when the literal cannot be found.
 */
function adapterEntryCount(registrySource) {
  const assignMatch = registrySource.match(
    /Object\.assign\(\s*ADAPTER_MAP\s*,\s*\{([\s\S]*?)\}\s*\)\s*;/,
  );
  if (!assignMatch) {
    throw new Error(
      'could not locate `Object.assign(ADAPTER_MAP, { ... })` in registry.ts — ' +
        'parsing logic may be out of date.',
    );
  }
  const entries = assignMatch[1].match(/^\s*[A-Z0-9_]+\s*:\s*new\s+[A-Za-z0-9_]+\(/gm) || [];
  return entries.length;
}

/**
 * The top-level keys of the BACKEND_CONNECTOR_REGISTRY object literal: the
 * integration types that have a connector spec. Throws when the literal
 * cannot be found.
 */
function connectorRegistryKeys(source) {
  const start = source.search(/export const BACKEND_CONNECTOR_REGISTRY\b[^=]*=\s*\{/);
  if (start === -1) {
    throw new Error(
      'could not locate `export const BACKEND_CONNECTOR_REGISTRY ... = {` — parsing logic may be out of date.',
    );
  }
  const rest = source.slice(start);
  const close = rest.search(/^\};/m);
  const body = close === -1 ? rest : rest.slice(0, close);
  return Array.from(body.matchAll(/^ {2}([A-Z][A-Z0-9_]*):\s*\{/gm)).map((m) => m[1]);
}

/** The values of a GraphQL enum, in declaration order. Throws when it is missing. */
function graphqlEnumValues(schemaSource, enumName) {
  const match = schemaSource.match(new RegExp(`^enum\\s+${enumName}\\s*\\{([^}]*)\\}`, 'm'));
  if (!match) {
    throw new Error(`could not locate \`enum ${enumName}\` in schema.graphql.`);
  }
  return match[1]
    .split('\n')
    .map((line) => line.replace(/#.*$/, '').trim())
    .filter(Boolean);
}

const COUNT_CLAIM_PATTERNS = {
  integration: [
    /(\d+)\s+integration\s+(?:adapter\s+)?(?:types?|adapters?|connectors?)\b/gi,
    /Integration\s+Adapters\s*\((\d+)\)/gi,
  ],
  datastore: [
    /(\d+)\s+data\s?stores?\s+(?:adapters?|types?)\b/gi,
    /(\d+)\s+data\s?stores?\s+and\s+\d+\s+integration/gi,
    /Data\s?store\s+Adapters\s*\((\d+)\)/gi,
  ],
};

/**
 * Every "N integration types" / "N data store adapters" style count claim in
 * a text, as `{ count, line }` (1-based line), in document order.
 * `kind` is 'integration' or 'datastore'.
 */
function findCountClaims(text, kind) {
  const patterns = COUNT_CLAIM_PATTERNS[kind];
  const claims = [];
  text.split('\n').forEach((lineText, index) => {
    for (const pattern of patterns) {
      for (const match of lineText.matchAll(new RegExp(pattern.source, pattern.flags))) {
        claims.push({ count: parseInt(match[1], 10), line: index + 1, column: match.index });
      }
    }
  });
  return claims
    .sort((a, b) => a.line - b.line || a.column - b.column)
    .map(({ count, line }) => ({ count, line }));
}

/** The files whose count claims are checked: README.md first, then docs/*.md. */
function claimFiles(sources) {
  return [['README.md', sources.readme], ...Object.entries(sources.docs || {})];
}

// ---------------------------------------------------------------------------
// Checks: each returns an array of failure messages
// ---------------------------------------------------------------------------

function checkStackClaims(sources) {
  const claimMatch = sources.readme.match(/Deployed as focused CDK stacks:\s*([^\n]+?)\.\s*\n/);
  if (!claimMatch) {
    return [
      'Could not find a "Deployed as focused CDK stacks: ..." sentence in README.md ' +
        'to verify against backend/bin/app.ts.',
    ];
  }
  const claimed = Array.from(claimMatch[1].matchAll(/`([a-z0-9-]+)`/g))
    .map((m) => m[1])
    .sort();
  const actual = deployedStackNames(sources.appTsSource, sources.libFileNames);
  const same = claimed.length === actual.length && claimed.every((v, i) => v === actual[i]);
  if (same) return [];
  return [
    [
      'Stack list mismatch:',
      `  README claims:        ${JSON.stringify(claimed)}`,
      `  app.ts actually wires: ${JSON.stringify(actual)}`,
      `  - Missing from README: ${JSON.stringify(actual.filter((s) => !claimed.includes(s)))}`,
      `  - Extra in README:     ${JSON.stringify(claimed.filter((s) => !actual.includes(s)))}`,
    ].join('\n'),
  ];
}

function checkDatastoreClaims(sources) {
  const actual = adapterEntryCount(sources.adapterRegistrySource);
  const failures = [];

  const readmeClaims = findCountClaims(sources.readme, 'datastore');
  if (readmeClaims.length === 0) {
    failures.push(
      'Could not find any "<N> Data Store Adapters" claim in README.md to verify ' +
        'against backend/src/lambda/adapters/registry.ts.',
    );
  } else if (readmeClaims.some((c) => c.count !== actual)) {
    failures.push(
      [
        'Data store adapter count mismatch:',
        `  README claims: ${JSON.stringify(readmeClaims.map((c) => c.count))}`,
        `  ADAPTER_MAP actually has: ${actual} entries`,
      ].join('\n'),
    );
  }

  for (const [file, text] of Object.entries(sources.docs || {})) {
    for (const claim of findCountClaims(text, 'datastore')) {
      if (claim.count !== actual) {
        failures.push(
          `${file}:${claim.line}: claims ${claim.count} data store types, ` +
            `ADAPTER_MAP (backend/src/lambda/adapters/registry.ts) has ${actual} entries`,
        );
      }
    }
  }
  return failures;
}

function checkIntegrationClaims(sources) {
  const keys = connectorRegistryKeys(sources.connectorRegistrySource);
  const failures = [];

  let sawReadmeClaim = false;
  for (const [file, text] of claimFiles(sources)) {
    for (const claim of findCountClaims(text, 'integration')) {
      if (file === 'README.md') sawReadmeClaim = true;
      if (claim.count !== keys.length) {
        failures.push(
          `${file}:${claim.line}: claims ${claim.count} integration types, ` +
            `BACKEND_CONNECTOR_REGISTRY (backend/src/utils/connector-registry.ts) has ${keys.length} connector specs`,
        );
      }
    }
  }
  if (!sawReadmeClaim) {
    failures.push(
      'README.md has no "N integration types" claim to verify against BACKEND_CONNECTOR_REGISTRY.',
    );
  }

  const enumOnly = graphqlEnumValues(sources.schemaSource, 'IntegrationType').filter(
    (value) => !keys.includes(value),
  );
  for (const value of enumOnly) {
    const spelling = new RegExp(value.replace(/_/g, '[ _]?'), 'i');
    if (!spelling.test(sources.readme)) {
      failures.push(
        `README.md does not name IntegrationType value ${value}, which has no connector spec in ` +
          'BACKEND_CONNECTOR_REGISTRY: say that it is an enum value only, not a working connector.',
      );
    }
  }
  return failures;
}

// ---------------------------------------------------------------------------
// Alarm, resolver, toolchain, citation and runbook checks
// ---------------------------------------------------------------------------

/** The number of CloudWatch alarms the telemetry stack creates (`alarmName:` entries). */
function telemetryAlarmCount(telemetryStackSource) {
  return (telemetryStackSource.match(/^\s*alarmName:\s*`/gm) || []).length;
}

/** The number of top-level `*-resolver.ts` Lambda entry files (tests excluded). */
function resolverFileCount(lambdaFileNames) {
  return lambdaFileNames.filter((f) => /-resolver\.ts$/.test(f) && !/\.test\.ts$/.test(f)).length;
}

function claimsOnLines(text, pattern) {
  const claims = [];
  text.split('\n').forEach((lineText, index) => {
    for (const match of lineText.matchAll(new RegExp(pattern.source, pattern.flags))) {
      claims.push({ count: parseInt(match[1], 10), line: index + 1 });
    }
  });
  return claims;
}

function checkAlarmClaims(sources) {
  const actual = telemetryAlarmCount(sources.telemetryStackSource);
  const failures = [];
  const where = `backend/lib/telemetry-stack.ts has ${actual} alarmName entries`;

  const readmeClaims = claimsOnLines(sources.readme, /dashboard and (\d+) (?:SLO )?alarms/gi);
  if (readmeClaims.length === 0) {
    failures.push('README.md has no "dashboard and N alarms" claim to verify against the telemetry stack.');
  }
  for (const claim of readmeClaims) {
    if (claim.count !== actual) {
      failures.push(`README.md:${claim.line}: claims ${claim.count} alarms, ${where}`);
    }
  }

  const observability = (sources.docs || {})['docs/OBSERVABILITY.md'];
  if (observability !== undefined) {
    for (const claim of claimsOnLines(observability, /^## Alarms \((\d+)\b/g)) {
      if (claim.count !== actual) {
        failures.push(`docs/OBSERVABILITY.md:${claim.line}: claims ${claim.count} alarms, ${where}`);
      }
    }
  }
  return failures;
}

function checkResolverClaims(sources) {
  const actual = resolverFileCount(sources.lambdaFileNames);
  const where = `backend/src/lambda has ${actual} \`*-resolver.ts\` files`;
  const failures = [];

  const claims = claimsOnLines(sources.backendReadme, /(\d+)\s+(?:`\*-resolver\.ts`\s+files|resolver files)/g);
  if (claims.length === 0) {
    failures.push('backend/README.md has no "N `*-resolver.ts` files" claim to verify against backend/src/lambda.');
  }
  for (const claim of claims) {
    if (claim.count !== actual) {
      failures.push(`backend/README.md:${claim.line}: claims ${claim.count} resolver files, ${where}`);
    }
  }

  for (const [file, text] of [['backend/README.md', sources.backendReadme], ...Object.entries(sources.docs || {})]) {
    for (const claim of claimsOnLines(text, /(\d+)\+\s+resolvers/g)) {
      if (claim.count > actual) {
        failures.push(`${file}:${claim.line}: claims ${claim.count}+ resolvers, ${where}`);
      }
    }
  }
  return failures;
}

/** The Python ("3.15") and Node ("26") versions of the Lambda runtimes. */
function runtimeVersions(runtimeConstantsSource) {
  const python = runtimeConstantsSource.match(/PYTHON_RUNTIME\s*=\s*lambda\.Runtime\.PYTHON_(\d+)_(\d+)/);
  if (!python) {
    throw new Error('could not locate `PYTHON_RUNTIME = lambda.Runtime.PYTHON_N_NN` in runtime-constants.ts.');
  }
  const node = runtimeConstantsSource.match(/NODE_RUNTIME\s*=\s*lambda\.Runtime\.NODEJS_(\d+)_X/);
  if (!node) {
    throw new Error('could not locate `NODE_RUNTIME = lambda.Runtime.NODEJS_NN_X` in runtime-constants.ts.');
  }
  return { python: `${python[1]}.${python[2]}`, node: node[1] };
}

function checkToolchainClaims(sources) {
  const { python, node } = runtimeVersions(sources.runtimeConstantsSource);
  const failures = [];
  const files = [
    ['README.md', sources.readme],
    ['backend/README.md', sources.backendReadme || ''],
    ...Object.entries(sources.docs || {}),
  ];
  for (const [file, text] of files) {
    text.split('\n').forEach((lineText, index) => {
      for (const match of lineText.matchAll(/\bPython (3\.\d+)\b/g)) {
        if (match[1] !== python) {
          failures.push(
            `${file}:${index + 1}: names Python ${match[1]}, the Lambda runtime is Python ${python} (backend/lib/runtime-constants.ts)`,
          );
        }
      }
      for (const match of lineText.matchAll(/\bNode\.js (\d+)/g)) {
        if (match[1] !== node) {
          failures.push(
            `${file}:${index + 1}: names Node.js ${match[1]}, the Lambda runtime is Node.js ${node} (backend/lib/runtime-constants.ts)`,
          );
        }
      }
    });
  }
  return failures;
}

/**
 * Backticked `dir/file.ext:first-last` citations in a text, with the 1-based
 * line of the text they sit on. Only paths with a directory part count, and a
 * path may carry several ranges (`file:1-2:7-9`).
 */
function citedFileLines(text) {
  const out = [];
  text.split('\n').forEach((lineText, index) => {
    for (const match of lineText.matchAll(/`([\w.@-]+(?:\/[\w.@-]+)+\.[A-Za-z]+)((?::\d+(?:-\d+)?)+)`/g)) {
      for (const range of match[2].matchAll(/:(\d+)(?:-(\d+))?/g)) {
        const first = parseInt(range[1], 10);
        out.push({ file: match[1], first, last: range[2] ? parseInt(range[2], 10) : first, line: index + 1 });
      }
    }
  });
  return out;
}

function checkRegisterCitations(sources) {
  const file = 'docs/RISK_REGISTER.md';
  const text = (sources.docs || {})[file];
  if (text === undefined) return [`${file} is missing.`];
  const failures = [];
  for (const cite of citedFileLines(text)) {
    const range = cite.last !== cite.first ? `${cite.first}-${cite.last}` : `${cite.first}`;
    const stat = sources.statFile(cite.file);
    if (!stat) {
      failures.push(`${file}:${cite.line}: cites ${cite.file}:${range}, which does not exist`);
    } else if (cite.last > stat.lines) {
      failures.push(
        `${file}:${cite.line}: cites ${cite.file}:${range}, but the file has ${stat.lines} lines; update the citation`,
      );
    }
  }
  return failures;
}

const RUNBOOK_DOC = /^docs\/(?:[A-Za-z_]*RUNBOOKS?[A-Za-z_]*\.md|runbooks\/[^/]+\.md)$/;
const REPO_PATH_REFERENCE = /`((?:backend|arbiter|frontend|scripts|docs|service|\.github)\/[^`\s]+)`/g;
const MODULE_SUFFIXES = ['', '.py', '.ts', '.tsx', '.js', '.mjs', '.sh', '.md', '.json'];

function isValidIsoDate(value) {
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function checkRunbookFreshness(sources) {
  const today = sources.today || new Date().toISOString().slice(0, 10);
  const failures = [];
  for (const [file, text] of Object.entries(sources.docs || {})) {
    if (!RUNBOOK_DOC.test(file)) continue;

    const verified = text.match(/Last verified against code:\*{0,2}\s*(\d{4}-\d{2}-\d{2})/);
    if (!verified) {
      failures.push(`${file}: no "Last verified against code: YYYY-MM-DD" line`);
    } else if (!isValidIsoDate(verified[1])) {
      failures.push(`${file}: last-verified date ${verified[1]} is not a valid date`);
    } else if (verified[1] > today) {
      failures.push(`${file}: last-verified date ${verified[1]} is in the future (today is ${today})`);
    }

    text.split('\n').forEach((lineText, index) => {
      for (const match of lineText.matchAll(REPO_PATH_REFERENCE)) {
        const reference = match[1]
          .replace(/#.*$/, '')
          .replace(/(?::\d+(?:-\d+)?)+$/, '')
          .replace(/[.,;:]+$/, '');
        if (/[*<>{}()$]/.test(reference) || /(^|\/)\.env/.test(reference)) continue;
        if (!MODULE_SUFFIXES.some((suffix) => sources.statFile(reference + suffix))) {
          failures.push(`${file}:${index + 1}: cites ${reference}, which does not exist`);
        }
      }
    });
  }
  return failures;
}

/**
 * Environment variables the rollout runbook names must be read by some code.
 * The runbook once told operators to set a per-Lambda GOVERNANCE_MODE that no
 * code reads. A name the runbook lists on purpose as retired carries a
 * `<!-- doc-claims: retired NAME -->` marker.
 */
const ENV_VARIABLE_DOCS = ['docs/GOVERNANCE_ROLLOUT_RUNBOOK.md'];

function envVariableIsMentioned(corpus, name) {
  return new RegExp(`(?<![A-Z0-9_])${name}(?![A-Z0-9_])`).test(corpus);
}

function envVariableIsRead(corpus, name) {
  const read = [
    `process\\.env\\.${name}(?![A-Z0-9_])`,
    `process\\.env\\[\\s*['"]${name}['"]`,
    `environ(?:\\.get)?\\(\\s*['"]${name}['"]`,
    `environ\\[\\s*['"]${name}['"]`,
    `getenv\\(\\s*['"]${name}['"]`,
  ].join('|');
  return new RegExp(read).test(corpus);
}

function checkRunbookEnvVariables(sources) {
  const failures = [];
  for (const file of ENV_VARIABLE_DOCS) {
    const text = (sources.docs || {})[file];
    if (text === undefined) {
      failures.push(`${file} is missing.`);
      continue;
    }
    const retired = new Set(
      Array.from(text.matchAll(/<!--\s*doc-claims:\s*retired\s+([A-Z0-9_]+)\s*-->/g)).map((m) => m[1]),
    );
    for (const name of retired) {
      if (envVariableIsRead(sources.codeCorpus, name)) {
        failures.push(`${file}: marks ${name} retired, but code under backend/ or arbiter/ reads it`);
      }
    }
    const reported = new Set();
    text.split('\n').forEach((lineText, index) => {
      for (const match of lineText.matchAll(/`([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)(?:=[^`]*)?`/g)) {
        const name = match[1];
        if (retired.has(name) || reported.has(name) || envVariableIsMentioned(sources.codeCorpus, name)) continue;
        reported.add(name);
        failures.push(
          `${file}:${index + 1}: names ${name}, which no source file under backend/ or arbiter/ mentions; ` +
            'remove it, or mark it retired with <!-- doc-claims: retired NAME -->',
        );
      }
    });
  }
  return failures;
}

const CHECKS = [
  checkStackClaims,
  checkDatastoreClaims,
  checkIntegrationClaims,
  checkAlarmClaims,
  checkResolverClaims,
  checkToolchainClaims,
  checkRegisterCitations,
  checkRunbookFreshness,
  checkRunbookEnvVariables,
];

// ---------------------------------------------------------------------------
// I/O
// ---------------------------------------------------------------------------

const CORPUS_ROOTS = ['backend/lib', 'backend/src', 'backend/bin', 'arbiter'];
const CORPUS_EXTENSIONS = new Set(['.ts', '.py', '.js', '.mjs', '.sh', '.json', '.yml']);
const CORPUS_SKIP_DIRS = new Set(['node_modules', '__tests__', 'dist', 'cdk.out', '__pycache__', '.venv']);

/** The text of every non-test source file under backend/ and arbiter/, plus deploy.sh and .env.example. */
function readCodeCorpus(root) {
  const chunks = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      // intentional: a source root that does not exist contributes nothing
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!CORPUS_SKIP_DIRS.has(entry.name)) walk(full);
      } else if (CORPUS_EXTENSIONS.has(path.extname(entry.name)) && !/\.test\./.test(entry.name)) {
        chunks.push(fs.readFileSync(full, 'utf8'));
      }
    }
  };
  for (const rel of CORPUS_ROOTS) walk(path.join(root, rel));
  for (const rel of ['deploy.sh', path.join('backend', '.env.example')]) {
    try {
      chunks.push(fs.readFileSync(path.join(root, rel), 'utf8'));
    } catch (err) {
      // intentional: optional file
    }
  }
  return chunks.join('\n');
}

function loadSources(root) {
  const read = (...parts) => {
    const rel = path.join(...parts);
    return readFileOrDie(path.join(root, rel), rel);
  };
  const docsDir = path.join(root, 'docs');
  const docs = {};
  for (const name of fs.readdirSync(docsDir).filter((f) => f.endsWith('.md')).sort()) {
    docs[`docs/${name}`] = read('docs', name);
  }
  const runbooksDir = path.join(docsDir, 'runbooks');
  if (fs.existsSync(runbooksDir)) {
    for (const name of fs.readdirSync(runbooksDir).filter((f) => f.endsWith('.md')).sort()) {
      docs[`docs/runbooks/${name}`] = read('docs', 'runbooks', name);
    }
  }
  const codeCorpus = readCodeCorpus(root);
  const statFile = (rel) => {
    try {
      const full = path.join(root, rel);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) return { lines: 0 };
      const content = fs.readFileSync(full, 'utf8');
      return { lines: content.split('\n').length - (content.endsWith('\n') ? 1 : 0) };
    } catch (err) {
      // intentional: a missing path is the answer ("does not exist"), not an error
      return null;
    }
  };
  return {
    backendReadme: read('backend', 'README.md'),
    lambdaFileNames: fs.readdirSync(path.join(root, 'backend', 'src', 'lambda')),
    telemetryStackSource: read('backend', 'lib', 'telemetry-stack.ts'),
    runtimeConstantsSource: read('backend', 'lib', 'runtime-constants.ts'),
    codeCorpus,
    statFile,
    readme: read('README.md'),
    docs,
    appTsSource: read('backend', 'bin', 'app.ts'),
    libFileNames: fs.readdirSync(path.join(root, 'backend', 'lib')),
    adapterRegistrySource: read('backend', 'src', 'lambda', 'adapters', 'registry.ts'),
    connectorRegistrySource: read('backend', 'src', 'utils', 'connector-registry.ts'),
    schemaSource: read('backend', 'src', 'schema', 'schema.graphql'),
  };
}

function collectFailures(sources) {
  return CHECKS.flatMap((check) => check(sources));
}

function main() {
  const sources = loadSources(REPO_ROOT);
  let failures;
  try {
    failures = collectFailures(sources);
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }

  if (failures.length > 0) {
    console.error('verify-doc-claims: README.md and docs/ are out of sync with the codebase.\n');
    console.error(failures.join('\n\n'));
    process.exit(1);
  }

  const stacks = deployedStackNames(sources.appTsSource, sources.libFileNames);
  console.log(
    `verify-doc-claims: OK — ${stacks.length} stacks (${stacks.join(', ')}), ` +
      `${adapterEntryCount(sources.adapterRegistrySource)} data store adapters and ` +
      `${connectorRegistryKeys(sources.connectorRegistrySource).length} integration types, ` +
      `${telemetryAlarmCount(sources.telemetryStackSource)} alarms and ` +
      `${resolverFileCount(sources.lambdaFileNames)} resolver files match README.md and docs/; ` +
      'toolchain versions, register citations and runbook freshness check out.',
  );
}

if (require.main === module) {
  main();
}

module.exports = {
  deployedStackNames,
  adapterEntryCount,
  connectorRegistryKeys,
  graphqlEnumValues,
  findCountClaims,
  checkStackClaims,
  checkDatastoreClaims,
  checkIntegrationClaims,
  telemetryAlarmCount,
  resolverFileCount,
  runtimeVersions,
  checkAlarmClaims,
  checkResolverClaims,
  checkToolchainClaims,
  citedFileLines,
  checkRegisterCitations,
  checkRunbookFreshness,
  checkRunbookEnvVariables,
  collectFailures,
  loadSources,
};
