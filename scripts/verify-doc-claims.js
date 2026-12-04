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

const CHECKS = [checkStackClaims, checkDatastoreClaims, checkIntegrationClaims];

// ---------------------------------------------------------------------------
// I/O
// ---------------------------------------------------------------------------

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
  return {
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
      `${connectorRegistryKeys(sources.connectorRegistrySource).length} integration types match README.md and docs/.`,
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
  collectFailures,
  loadSources,
};
