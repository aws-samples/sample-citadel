/**
 * designAssessmentService: get, start and submit against the AppSync schema
 * (backend/src/schema/schema.graphql, AgentDesignAssessment).
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  GET_DESIGN_ASSESSMENT,
  START_DESIGN_ASSESSMENT,
  SUBMIT_DESIGN_ASSESSMENT,
  getDesignAssessment,
  loadOrStartDesignAssessment,
  startDesignAssessment,
  submitDesignAssessment,
  type DesignAssessment,
  type SubmitDesignAssessmentInput,
} from '../designAssessmentService';

const mockQuery = jest.fn();
const mockMutate = jest.fn();
jest.mock('../server', () => ({
  __esModule: true,
  default: {
    query: (...args: unknown[]) => mockQuery(...args),
    mutate: (...args: unknown[]) => mockMutate(...args),
  },
}));

function row(over: Partial<DesignAssessment> = {}): DesignAssessment {
  return {
    projectId: 'p-1',
    archetype: null,
    archetypeConfidence: null,
    archetypeStatus: 'PENDING',
    dimensionRanking: [],
    accessibleDataSources: [],
    primaryRiskAreas: [],
    completedAt: null,
    completedBy: null,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...over,
  };
}

beforeEach(() => {
  mockQuery.mockReset();
  mockMutate.mockReset();
});

describe('operation documents', () => {
  const schema = fs.readFileSync(
    path.resolve(__dirname, '../../../../backend/src/schema/schema.graphql'),
    'utf8',
  );

  it('use the argument names and types of the schema', () => {
    expect(schema).toContain('getAgentDesignAssessment(projectId: ID!): AgentDesignAssessment');
    expect(schema).toContain('startAgentDesignAssessment(projectId: ID!): AgentDesignAssessment!');
    expect(GET_DESIGN_ASSESSMENT).toContain('getAgentDesignAssessment(projectId: $projectId)');
    expect(START_DESIGN_ASSESSMENT).toContain('startAgentDesignAssessment(projectId: $projectId)');
    expect(SUBMIT_DESIGN_ASSESSMENT).toContain('$archetype: GovernanceArchetype!');
    expect(SUBMIT_DESIGN_ASSESSMENT).toContain('$archetypeConfidence: Float');
    expect(SUBMIT_DESIGN_ASSESSMENT).toContain('$dimensionRanking: [DimensionComplexityInput!]!');
    expect(SUBMIT_DESIGN_ASSESSMENT).toContain('$accessibleDataSources: [String!]!');
    expect(SUBMIT_DESIGN_ASSESSMENT).toContain('$primaryRiskAreas: [String!]!');
  });
});

describe('getDesignAssessment', () => {
  it('returns the row', async () => {
    mockQuery.mockResolvedValue({ getAgentDesignAssessment: row() });
    await expect(getDesignAssessment('p-1')).resolves.toEqual(row());
    expect(mockQuery).toHaveBeenCalledWith(GET_DESIGN_ASSESSMENT, { projectId: 'p-1' });
  });

  it('returns null when there is no row', async () => {
    mockQuery.mockResolvedValue({ getAgentDesignAssessment: null });
    await expect(getDesignAssessment('p-1')).resolves.toBeNull();
  });
});

describe('startDesignAssessment', () => {
  it('sends the start mutation', async () => {
    mockMutate.mockResolvedValue({ startAgentDesignAssessment: row() });
    await expect(startDesignAssessment('p-1')).resolves.toEqual(row());
    expect(mockMutate).toHaveBeenCalledWith(START_DESIGN_ASSESSMENT, { projectId: 'p-1' });
  });
});

describe('submitDesignAssessment', () => {
  const input: SubmitDesignAssessmentInput = {
    projectId: 'p-1',
    archetype: 'HYBRID_IT_OT',
    dimensionRanking: [
      { dimension: 'CODE', rank: 2, rationale: 'a' },
      { dimension: 'DATA', rank: 1, rationale: 'b' },
      { dimension: 'INTEGRATION', rank: 4, rationale: 'c' },
      { dimension: 'INFRASTRUCTURE', rank: 3, rationale: 'd' },
    ],
    accessibleDataSources: ['s3'],
    primaryRiskAreas: ['pii'],
  };

  it('passes the input through as the mutation variables', async () => {
    const done = row({ completedAt: '2026-01-02T00:00:00Z' });
    mockMutate.mockResolvedValue({ submitAgentDesignAssessment: done });
    await expect(submitDesignAssessment(input)).resolves.toEqual(done);
    expect(mockMutate).toHaveBeenCalledWith(SUBMIT_DESIGN_ASSESSMENT, input);
  });

  it('lets a server error through', async () => {
    mockMutate.mockRejectedValue(new Error('ValidationError: accessibleDataSources entries must be non-empty strings'));
    await expect(submitDesignAssessment(input)).rejects.toThrow('non-empty strings');
  });
});

describe('loadOrStartDesignAssessment', () => {
  it('starts only when get returns null', async () => {
    mockQuery.mockResolvedValue({ getAgentDesignAssessment: null });
    mockMutate.mockResolvedValue({ startAgentDesignAssessment: row() });
    await expect(loadOrStartDesignAssessment('p-1')).resolves.toEqual(row());
    expect(mockMutate).toHaveBeenCalledTimes(1);
  });

  it('reuses a PENDING row without calling start', async () => {
    mockQuery.mockResolvedValue({ getAgentDesignAssessment: row() });
    await expect(loadOrStartDesignAssessment('p-1')).resolves.toEqual(row());
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('returns a completed row without calling start', async () => {
    const done = row({ completedAt: '2026-01-02T00:00:00Z' });
    mockQuery.mockResolvedValue({ getAgentDesignAssessment: done });
    await expect(loadOrStartDesignAssessment('p-1')).resolves.toEqual(done);
    expect(mockMutate).not.toHaveBeenCalled();
  });
});
