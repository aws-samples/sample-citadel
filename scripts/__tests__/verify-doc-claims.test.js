/**
 * Tests for scripts/verify-doc-claims.js.
 *
 * The script cross-checks factual claims in README.md and docs/ against the
 * code. Each check is a pure function over source text, so the tests feed it
 * small fixtures, including a deliberately wrong claim for every check (a
 * check that cannot fail proves nothing). One test runs the script against
 * the real repository, so a claim that drifts fails the Scripts job.
 */

'use strict';

const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.resolve(__dirname, '..', 'verify-doc-claims.js');
const {
  connectorRegistryKeys,
  graphqlEnumValues,
  findCountClaims,
  checkIntegrationClaims,
  checkDatastoreClaims,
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
} = require(SCRIPT);

const REGISTRY_SOURCE = [
  'export const BACKEND_CONNECTOR_REGISTRY: Record<string, ConnectorSpec> = {',
  '  CONFLUENCE: {',
  '    type: "CONFLUENCE",',
  '    authentication: { method: AuthenticationMethod.API_KEY },',
  '  },',
  '  JIRA: {',
  '    type: "JIRA",',
  '  },',
  '  MCP_SERVER: {',
  '    type: "MCP_SERVER",',
  '  },',
  '};',
  '',
  'export function getConnectorSpec(type: string) {',
  '  return BACKEND_CONNECTOR_REGISTRY[type];',
  '}',
].join('\n');

const SCHEMA_SOURCE = [
  'enum IntegrationType {',
  '  CONFLUENCE',
  '  JIRA',
  '  SHAREPOINT',
  '  MCP_SERVER',
  '}',
  '',
  'enum AuthenticationMethod {',
  '  API_KEY',
  '}',
].join('\n');

describe('connectorRegistryKeys', () => {
  test('returns the top-level keys of BACKEND_CONNECTOR_REGISTRY only', () => {
    expect(connectorRegistryKeys(REGISTRY_SOURCE)).toEqual(['CONFLUENCE', 'JIRA', 'MCP_SERVER']);
  });

  test('does not count nested keys or keys after the literal closes', () => {
    const source = `${REGISTRY_SOURCE}\nconst OTHER = {\n  EXTRA: {\n  },\n};\n`;
    expect(connectorRegistryKeys(source)).toEqual(['CONFLUENCE', 'JIRA', 'MCP_SERVER']);
  });

  test('throws when the literal cannot be found', () => {
    expect(() => connectorRegistryKeys('const nothing = 1;')).toThrow(/BACKEND_CONNECTOR_REGISTRY/);
  });
});

describe('graphqlEnumValues', () => {
  test('returns the values of the named enum only', () => {
    expect(graphqlEnumValues(SCHEMA_SOURCE, 'IntegrationType')).toEqual([
      'CONFLUENCE',
      'JIRA',
      'SHAREPOINT',
      'MCP_SERVER',
    ]);
  });

  test('throws when the enum is missing', () => {
    expect(() => graphqlEnumValues(SCHEMA_SOURCE, 'NoSuchEnum')).toThrow(/NoSuchEnum/);
  });
});

describe('findCountClaims', () => {
  test.each([
    ['**13 Integration Types.** Seven SaaS', 'integration', [13]],
    ['through 26 data store adapters and 13 integration types.', 'integration', [13]],
    ['all 13 integration adapter types return', 'integration', [13]],
    ['behind 27 datastore and 13 integration adapters, each', 'integration', [13]],
    ['Integration Adapters (13)', 'integration', [13]],
    ['It has 10 integration connectors.', 'integration', [10]],
    ['**26 Data Store Adapters.** A unified', 'datastore', [26]],
    ['All 27 datastore types and 13 integration types', 'datastore', [27]],
    ['27 data store adapters + 13 integration adapters', 'datastore', [27]],
    ['behind 27 datastore and 13 integration adapters', 'datastore', [27]],
    ['Datastore Adapters (27)', 'datastore', [27]],
  ])('finds the count in %j (%s)', (text, kind, expected) => {
    expect(findCountClaims(text, kind).map((c) => c.count)).toEqual(expected);
  });

  test.each([
    ['A page of 13 results about integrations', 'integration'],
    ['Seven integration types are SaaS', 'integration'],
    ['3 data stores were created', 'datastore'],
    ['the 5 stores of datastore type', 'datastore'],
  ])('ignores %j', (text, kind) => {
    expect(findCountClaims(text, kind)).toEqual([]);
  });

  test('reports the 1-based line of each claim', () => {
    const claims = findCountClaims('intro\n\nThe 13 integration types\n', 'integration');
    expect(claims).toEqual([expect.objectContaining({ count: 13, line: 3 })]);
  });
});

describe('checkIntegrationClaims', () => {
  const base = () => ({
    connectorRegistrySource: REGISTRY_SOURCE,
    schemaSource: SCHEMA_SOURCE,
    readme: '**3 Integration Types.** Confluence, Jira, MCP. SharePoint has no connector.\n',
    docs: { 'docs/ARCHITECTURE.md': 'All 3 integration types implement the interface.\n' },
  });

  test('passes when every claim matches the registry and enum-only types are disclosed', () => {
    expect(checkIntegrationClaims(base())).toEqual([]);
  });

  test('fails when the README claims more integration types than the registry holds', () => {
    const sources = { ...base(), readme: '**13 Integration Types.** SharePoint has no connector.\n' };
    const failures = checkIntegrationClaims(sources);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/README\.md:1/);
    expect(failures[0]).toMatch(/claims 13/);
    expect(failures[0]).toMatch(/3 connector specs/);
  });

  test('fails when a doc under docs/ claims the wrong count', () => {
    const sources = {
      ...base(),
      docs: { 'docs/ADAPTER_GUIDE.md': 'one\ntwo\nall 13 integration types implement it\n' },
    };
    const failures = checkIntegrationClaims(sources);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/docs\/ADAPTER_GUIDE\.md:3/);
  });

  test('fails when the README does not name an enum value that has no connector', () => {
    const sources = { ...base(), readme: '**3 Integration Types.** Confluence, Jira, MCP.\n' };
    const failures = checkIntegrationClaims(sources);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/SHAREPOINT/);
    expect(failures[0]).toMatch(/no connector/);
  });

  test('accepts the display spelling of an enum-only type', () => {
    const sources = {
      ...base(),
      readme: '**3 Integration Types.** The enum also lists SharePoint, which has no connector.\n',
    };
    expect(checkIntegrationClaims(sources)).toEqual([]);
  });

  test('fails when the README states no integration count at all', () => {
    const sources = { ...base(), readme: 'SharePoint has no connector.\n' };
    const failures = checkIntegrationClaims(sources);
    expect(failures.join('\n')).toMatch(/no "N integration types" claim/);
  });
});

describe('checkDatastoreClaims', () => {
  const adapterRegistrySource = [
    'Object.assign(ADAPTER_MAP, {',
    '  S3: new S3Adapter(),',
    '  DYNAMODB: new DynamoDBAdapter(),',
    '});',
  ].join('\n');

  test('passes when README and docs agree with ADAPTER_MAP', () => {
    const sources = {
      adapterRegistrySource,
      readme: '**2 Data Store Adapters.** S3 and DynamoDB.\n',
      docs: { 'docs/ARCHITECTURE.md': 'All 2 datastore types implement it.\n' },
    };
    expect(checkDatastoreClaims(sources)).toEqual([]);
  });

  test('fails when a doc under docs/ keeps a stale datastore count', () => {
    const sources = {
      adapterRegistrySource,
      readme: '**2 Data Store Adapters.** S3 and DynamoDB.\n',
      docs: { 'docs/ARCHITECTURE.md': 'All 27 datastore types implement it.\n' },
    };
    const failures = checkDatastoreClaims(sources);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/docs\/ARCHITECTURE\.md:1/);
    expect(failures[0]).toMatch(/claims 27/);
  });

  test('fails when the README has no datastore count', () => {
    const failures = checkDatastoreClaims({ adapterRegistrySource, readme: 'nothing\n', docs: {} });
    expect(failures.join('\n')).toMatch(/Data Store Adapters/);
  });
});

describe('telemetryAlarmCount', () => {
  test('counts the alarmName entries of the telemetry stack', () => {
    const source = [
      'new cloudwatch.Alarm(this, "A", {',
      '  alarmName: `citadel-a-${env}`,',
      '});',
      'new cloudwatch.Alarm(this, "B", {',
      '    alarmName: `citadel-b-${env}`,',
      '});',
      '// alarmName: `citadel-commented-${env}` is a comment, not an alarm',
    ].join('\n');
    expect(telemetryAlarmCount(source)).toBe(2);
  });
});

describe('resolverFileCount', () => {
  test('counts only top-level *-resolver.ts files', () => {
    const names = ['a-resolver.ts', 'b-resolver.ts', 'c-resolver.test.ts', 'resolver-helper.ts', 'd-resolver.js'];
    expect(resolverFileCount(names)).toBe(2);
  });
});

describe('checkAlarmClaims', () => {
  const base = () => ({
    telemetryStackSource: ['alarmName: `a`', 'alarmName: `b`', 'alarmName: `c`'].join('\n'),
    readme: 'A dashboard and 3 alarms owned by the telemetry stack.\n',
    docs: { 'docs/OBSERVABILITY.md': '## Alarms (3 — all → the topic)\n' },
  });

  test('passes when README and OBSERVABILITY state the stack count', () => {
    expect(checkAlarmClaims(base())).toEqual([]);
  });

  test('fails when the README states another alarm count', () => {
    const failures = checkAlarmClaims({ ...base(), readme: 'A dashboard and six alarms; a dashboard and 6 alarms\n' });
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/README\.md:1: claims 6 alarms/);
    expect(failures[0]).toMatch(/3 alarmName/);
  });

  test('fails when the OBSERVABILITY heading states another count', () => {
    const failures = checkAlarmClaims({ ...base(), docs: { 'docs/OBSERVABILITY.md': 'x\n## Alarms (8 — all)\n' } });
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/docs\/OBSERVABILITY\.md:2: claims 8 alarms/);
  });

  test('fails when the README has no alarm count', () => {
    expect(checkAlarmClaims({ ...base(), readme: 'nothing\n' }).join('\n')).toMatch(/no "dashboard and N alarms" claim/);
  });
});

describe('checkResolverClaims', () => {
  const lambdaFileNames = ['a-resolver.ts', 'b-resolver.ts', 'c-resolver.ts', 'x.ts'];

  test('passes when backend/README states the resolver file count', () => {
    const sources = {
      lambdaFileNames,
      backendReadme: '│   └── ... (3 `*-resolver.ts` files in total)\n',
      docs: {},
    };
    expect(checkResolverClaims(sources)).toEqual([]);
  });

  test('fails when backend/README states a stale count', () => {
    const sources = {
      lambdaFileNames,
      backendReadme: 'intro\n│   └── ... (13 resolver files total)\n',
      docs: {},
    };
    const failures = checkResolverClaims(sources);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/backend\/README\.md:2: claims 13 resolver files/);
    expect(failures[0]).toMatch(/3 `\*-resolver\.ts` files/);
  });

  test('fails when a doc claims more "N+ resolvers" than exist', () => {
    const sources = {
      lambdaFileNames,
      backendReadme: '(3 `*-resolver.ts` files in total)\n',
      docs: { 'docs/RESOLVER_GUIDE.md': 'All 40+ resolvers follow the same pattern.\n' },
    };
    const failures = checkResolverClaims(sources);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/docs\/RESOLVER_GUIDE\.md:1: claims 40\+ resolvers/);
  });

  test('accepts an "N+ resolvers" claim at or below the count', () => {
    const sources = {
      lambdaFileNames,
      backendReadme: '(3 `*-resolver.ts` files in total)\n',
      docs: { 'docs/RESOLVER_GUIDE.md': 'All 3+ resolvers follow the same pattern.\n' },
    };
    expect(checkResolverClaims(sources)).toEqual([]);
  });

  test('fails when backend/README has no resolver count', () => {
    expect(checkResolverClaims({ lambdaFileNames, backendReadme: 'x\n', docs: {} }).join('\n')).toMatch(
      /no "N `\*-resolver\.ts` files" claim/,
    );
  });
});

describe('runtimeVersions', () => {
  test('reads the Python and Node majors from the CDK runtime constants', () => {
    const source = [
      'export const PYTHON_RUNTIME = lambda.Runtime.PYTHON_3_15;',
      'export const NODE_RUNTIME = lambda.Runtime.NODEJS_26_X;',
    ].join('\n');
    expect(runtimeVersions(source)).toEqual({ python: '3.15', node: '26' });
  });

  test('throws when a runtime constant is missing', () => {
    expect(() => runtimeVersions('export const NODE_RUNTIME = lambda.Runtime.NODEJS_26_X;')).toThrow(/PYTHON_RUNTIME/);
  });
});

describe('checkToolchainClaims', () => {
  const runtimeConstantsSource = [
    'export const PYTHON_RUNTIME = lambda.Runtime.PYTHON_3_15;',
    'export const NODE_RUNTIME = lambda.Runtime.NODEJS_26_X;',
  ].join('\n');

  test('passes when every Python and Node mention matches the runtimes', () => {
    const sources = {
      runtimeConstantsSource,
      readme: 'Prerequisites: Node.js 26+, Python 3.15, CDK 2.100+\n',
      backendReadme: 'Lambda (Node.js 26.x, Python 3.15)\n',
      docs: { 'docs/ARCHITECTURE.md': '(Python 3.15) and (Node.js 26.x)\n' },
    };
    expect(checkToolchainClaims(sources)).toEqual([]);
  });

  test('fails on a stale Python version in a doc', () => {
    const sources = {
      runtimeConstantsSource,
      readme: 'Node.js 26+, Python 3.15\n',
      backendReadme: '',
      docs: { 'docs/ARCHITECTURE.md': 'a\n(Python 3.14)\n' },
    };
    const failures = checkToolchainClaims(sources);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/docs\/ARCHITECTURE\.md:2: names Python 3\.14, the Lambda runtime is Python 3\.15/);
  });

  test('fails on a stale Node version in backend/README', () => {
    const sources = {
      runtimeConstantsSource,
      readme: 'Node.js 26+, Python 3.15\n',
      backendReadme: '- Node.js 18.x or later\n',
      docs: {},
    };
    const failures = checkToolchainClaims(sources);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/backend\/README\.md:1: names Node\.js 18, the Lambda runtime is Node\.js 26/);
  });

  test('accepts a Python minor that only appears in a "cp" wheel tag or a different tool name', () => {
    const sources = {
      runtimeConstantsSource,
      readme: 'Node.js 26+, Python 3.15\n',
      backendReadme: '',
      docs: { 'docs/DEPLOYMENT.md': 'a `cp315`-tagged wheel and python:3.15-slim-bookworm\n' },
    };
    expect(checkToolchainClaims(sources)).toEqual([]);
  });
});

describe('citedFileLines', () => {
  test('extracts file, first line and last line from backticked citations', () => {
    const text = 'see `backend/lib/a.ts:10-20`, `backend/lib/a.ts:5` and `docs/X.md` and `ci.yml:3`.';
    expect(citedFileLines(text)).toEqual([
      { file: 'backend/lib/a.ts', first: 10, last: 20, line: 1 },
      { file: 'backend/lib/a.ts', first: 5, last: 5, line: 1 },
    ]);
  });

  test('handles several line ranges on one file', () => {
    expect(citedFileLines('`backend/lib/a.ts:1-2:7-9`')).toEqual([
      { file: 'backend/lib/a.ts', first: 1, last: 2, line: 1 },
      { file: 'backend/lib/a.ts', first: 7, last: 9, line: 1 },
    ]);
  });
});

describe('checkRegisterCitations', () => {
  const stat = (file) => ({ 'backend/lib/a.ts': { lines: 50 } })[file] || null;

  test('passes when every cited range lies inside an existing file', () => {
    const sources = { docs: { 'docs/RISK_REGISTER.md': '| RR-1 | x | `backend/lib/a.ts:10-50` |\n' }, statFile: stat };
    expect(checkRegisterCitations(sources)).toEqual([]);
  });

  test('fails when the cited file does not exist', () => {
    const sources = { docs: { 'docs/RISK_REGISTER.md': '`backend/lib/gone.ts:1-2`\n' }, statFile: stat };
    const failures = checkRegisterCitations(sources);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/docs\/RISK_REGISTER\.md:1: cites backend\/lib\/gone\.ts:1-2, which does not exist/);
  });

  test('fails when the cited lines are past the end of the file', () => {
    const sources = { docs: { 'docs/RISK_REGISTER.md': '`backend/lib/a.ts:40-60`\n' }, statFile: stat };
    const failures = checkRegisterCitations(sources);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/cites backend\/lib\/a\.ts:40-60, but the file has 50 lines/);
  });

  test('fails when the register is missing', () => {
    expect(checkRegisterCitations({ docs: {}, statFile: stat }).join('\n')).toMatch(/RISK_REGISTER\.md is missing/);
  });
});

describe('checkRunbookFreshness', () => {
  const today = '2026-12-04';
  const stat = (file) => ({ 'backend/lib/a.ts': { lines: 5 } })[file] || null;
  const doc = (verified, extra = '') =>
    `# Runbook\n\n> **Last verified against code:** ${verified}. note\n\nSee \`backend/lib/a.ts\`.${extra}\n`;

  test('passes for a dated runbook whose file references exist', () => {
    const sources = { docs: { 'docs/X_RUNBOOK.md': doc('2026-12-04') }, statFile: stat, today };
    expect(checkRunbookFreshness(sources)).toEqual([]);
  });

  test('checks docs/runbooks/*.md and RUNBOOKS.md as runbooks too', () => {
    const sources = {
      docs: { 'docs/runbooks/a.md': '# A\n', 'docs/RUNBOOKS.md': '# B\n', 'docs/OTHER.md': '# not a runbook\n' },
      statFile: stat,
      today,
    };
    const failures = checkRunbookFreshness(sources);
    expect(failures).toHaveLength(2);
    expect(failures.join('\n')).toMatch(/docs\/runbooks\/a\.md/);
    expect(failures.join('\n')).toMatch(/docs\/RUNBOOKS\.md/);
  });

  test('fails when the last-verified line is missing', () => {
    const sources = { docs: { 'docs/X_RUNBOOK.md': '# X\n' }, statFile: stat, today };
    expect(checkRunbookFreshness(sources)[0]).toMatch(/docs\/X_RUNBOOK\.md: no "Last verified against code: YYYY-MM-DD" line/);
  });

  test('fails when the date is not a real date', () => {
    const sources = { docs: { 'docs/X_RUNBOOK.md': doc('2026-13-45') }, statFile: stat, today };
    expect(checkRunbookFreshness(sources)[0]).toMatch(/not a valid date/);
  });

  test('fails when the date is in the future', () => {
    const sources = { docs: { 'docs/X_RUNBOOK.md': doc('2027-01-01') }, statFile: stat, today };
    expect(checkRunbookFreshness(sources)[0]).toMatch(/is in the future/);
  });

  test('fails when a cited repository path no longer exists', () => {
    const sources = {
      docs: { 'docs/X_RUNBOOK.md': doc('2026-12-04', '\nAlso `backend/lib/removed.ts`.') },
      statFile: stat,
      today,
    };
    const failures = checkRunbookFreshness(sources);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/docs\/X_RUNBOOK\.md:6: cites backend\/lib\/removed\.ts, which does not exist/);
  });

  test('ignores local-only files, globs and placeholders in references', () => {
    const sources = {
      docs: { 'docs/X_RUNBOOK.md': doc('2026-12-04', '\n`backend/.env` `backend/lib/*.ts` `backend/lib/<name>.ts`') },
      statFile: stat,
      today,
    };
    expect(checkRunbookFreshness(sources)).toEqual([]);
  });

  test('checks the file of a reference that carries a #anchor, not the anchor', () => {
    const sources = {
      docs: { 'docs/X_RUNBOOK.md': doc('2026-12-04', '\n`backend/lib/a.ts#section` and `backend/lib/removed.ts#section`') },
      statFile: stat,
      today,
    };
    const failures = checkRunbookFreshness(sources);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/cites backend\/lib\/removed\.ts, which does not exist/);
  });

  test('resolves an extensionless module path to a source file', () => {
    const statModule = (file) => ({ 'arbiter/common/tracing.py': { lines: 9 } })[file] || null;
    const sources = {
      docs: { 'docs/X_RUNBOOK.md': doc('2026-12-04', '\n`arbiter/common/tracing`') },
      statFile: (f) => statModule(f) || stat(f),
      today,
    };
    expect(checkRunbookFreshness(sources)).toEqual([]);
  });
});

describe('checkRunbookEnvVariables', () => {
  const codeCorpus = 'const x = process.env.REGISTRY_ID; os.environ.get("AUTHORITY_UNITS_TABLE")';
  const doc = (body) => ({ 'docs/GOVERNANCE_ROLLOUT_RUNBOOK.md': `# R\n\n${body}\n` });

  test('passes when every environment variable the rollout runbook names appears in the code', () => {
    const sources = { docs: doc('Set `REGISTRY_ID` and `AUTHORITY_UNITS_TABLE`.'), codeCorpus };
    expect(checkRunbookEnvVariables(sources)).toEqual([]);
  });

  test('fails on a variable that no code reads (the retired per-Lambda GOVERNANCE_MODE)', () => {
    const sources = { docs: doc('Set `GOVERNANCE_MODE=shadow` on every Lambda.'), codeCorpus };
    const failures = checkRunbookEnvVariables(sources);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/docs\/GOVERNANCE_ROLLOUT_RUNBOOK\.md:3: names GOVERNANCE_MODE, which no source file under backend\/ or arbiter\/ mentions/);
  });

  test('accepts a variable the runbook explicitly lists as retired', () => {
    const sources = {
      docs: doc('<!-- doc-claims: retired GOVERNANCE_MODE -->\nNo code reads `GOVERNANCE_MODE`.'),
      codeCorpus,
    };
    expect(checkRunbookEnvVariables(sources)).toEqual([]);
  });

  test('a retired marker for one variable does not excuse another', () => {
    const sources = {
      docs: doc('<!-- doc-claims: retired GOVERNANCE_MODE -->\nSet `ROLLOUT_FLAG`.'),
      codeCorpus,
    };
    expect(checkRunbookEnvVariables(sources)).toHaveLength(1);
  });

  test('matches whole names: GOVERNANCE_MODE_UNRESOLVED_METRIC in the code is not GOVERNANCE_MODE', () => {
    const sources = {
      docs: doc('Set `GOVERNANCE_MODE`.'),
      codeCorpus: `${codeCorpus}\nexport const GOVERNANCE_MODE_UNRESOLVED_METRIC = "x";`,
    };
    expect(checkRunbookEnvVariables(sources)).toHaveLength(1);
  });

  test('fails when a variable marked retired is still read by code', () => {
    const sources = {
      docs: doc('<!-- doc-claims: retired REGISTRY_ID -->\nNo code reads `REGISTRY_ID`.'),
      codeCorpus,
    };
    const failures = checkRunbookEnvVariables(sources);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/marks REGISTRY_ID retired, but code under backend\/ or arbiter\/ reads it/);
  });

  test.each([
    'process.env.OLD_FLAG',
    'process.env["OLD_FLAG"]',
    "os.environ.get('OLD_FLAG')",
    "os.environ['OLD_FLAG']",
    'os.getenv("OLD_FLAG")',
  ])('recognises %s as a read of a retired variable', (read) => {
    const sources = { docs: doc('<!-- doc-claims: retired OLD_FLAG -->'), codeCorpus: read };
    expect(checkRunbookEnvVariables(sources)).toHaveLength(1);
  });

  test('ignores CamelCase metric names, SSM paths and single-word constants', () => {
    const sources = { docs: doc('`ApprovalDispatchWouldBlock` `/citadel/governance/enforce/<env>` `PERMIT`'), codeCorpus };
    expect(checkRunbookEnvVariables(sources)).toEqual([]);
  });
});

describe('verify-doc-claims CLI on the real repository', () => {
  test('exits 0: README and docs agree with the code', () => {
    const result = spawnSync('node', [SCRIPT], { encoding: 'utf8' });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/verify-doc-claims: OK/);
  });
});
