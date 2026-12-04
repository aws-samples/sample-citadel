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

describe('verify-doc-claims CLI on the real repository', () => {
  test('exits 0: README and docs agree with the code', () => {
    const result = spawnSync('node', [SCRIPT], { encoding: 'utf8' });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/verify-doc-claims: OK/);
  });
});
