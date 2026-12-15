/**
 * Design-assessment service (CIT-735): get, start and submit for a Project's
 * AgentDesignAssessment. The operations follow the AppSync schema
 * (backend/src/schema/schema.graphql, "AgentDesignAssessment"). The server
 * checks the caller's role and organisation; this module only sends requests.
 */
import serverService from './server';

export type GovernanceArchetype = 'MONOLITHIC_DB' | 'ENTERPRISE_APP_SPRAWL' | 'HYBRID_IT_OT';
export type FourDimension = 'CODE' | 'DATA' | 'INTEGRATION' | 'INFRASTRUCTURE';

export interface DimensionComplexity {
  dimension: FourDimension;
  rank: number;
  rationale: string;
}

export interface DesignAssessment {
  projectId: string;
  archetype: GovernanceArchetype | null;
  archetypeConfidence: number | null;
  archetypeStatus: 'PENDING' | 'CLASSIFIED' | 'PENDING_ESCALATION';
  dimensionRanking: DimensionComplexity[];
  accessibleDataSources: string[];
  primaryRiskAreas: string[];
  completedAt: string | null;
  completedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SubmitDesignAssessmentInput {
  projectId: string;
  archetype: GovernanceArchetype;
  /** Left out when the user gives none; the server then stores 1.0. */
  archetypeConfidence?: number;
  dimensionRanking: DimensionComplexity[];
  accessibleDataSources: string[];
  primaryRiskAreas: string[];
}

const ASSESSMENT_FIELDS = `
    projectId
    archetype
    archetypeConfidence
    archetypeStatus
    dimensionRanking {
      dimension
      rank
      rationale
    }
    accessibleDataSources
    primaryRiskAreas
    completedAt
    completedBy
    createdAt
    updatedAt`;

export const GET_DESIGN_ASSESSMENT = `query GetDesignAssessment($projectId: ID!) {
  getAgentDesignAssessment(projectId: $projectId) {${ASSESSMENT_FIELDS}
  }
}`;

export const START_DESIGN_ASSESSMENT = `mutation StartDesignAssessment($projectId: ID!) {
  startAgentDesignAssessment(projectId: $projectId) {${ASSESSMENT_FIELDS}
  }
}`;

export const SUBMIT_DESIGN_ASSESSMENT = `mutation SubmitDesignAssessment(
  $projectId: ID!
  $archetype: GovernanceArchetype!
  $archetypeConfidence: Float
  $dimensionRanking: [DimensionComplexityInput!]!
  $accessibleDataSources: [String!]!
  $primaryRiskAreas: [String!]!
) {
  submitAgentDesignAssessment(
    projectId: $projectId
    archetype: $archetype
    archetypeConfidence: $archetypeConfidence
    dimensionRanking: $dimensionRanking
    accessibleDataSources: $accessibleDataSources
    primaryRiskAreas: $primaryRiskAreas
  ) {${ASSESSMENT_FIELDS}
  }
}`;

/** The Project's assessment, or null when none was started. */
export async function getDesignAssessment(projectId: string): Promise<DesignAssessment | null> {
  const res = await serverService.query<{ getAgentDesignAssessment: DesignAssessment | null }>(
    GET_DESIGN_ASSESSMENT,
    { projectId },
  );
  return res.getAgentDesignAssessment ?? null;
}

/** Idempotent on the server: an existing row is returned unchanged. */
export async function startDesignAssessment(projectId: string): Promise<DesignAssessment> {
  const res = await serverService.mutate<{ startAgentDesignAssessment: DesignAssessment }>(
    START_DESIGN_ASSESSMENT,
    { projectId },
  );
  return res.startAgentDesignAssessment;
}

/** Terminal on the server: the first valid submit completes the assessment. */
export async function submitDesignAssessment(
  input: SubmitDesignAssessmentInput,
): Promise<DesignAssessment> {
  const res = await serverService.mutate<{ submitAgentDesignAssessment: DesignAssessment }>(
    SUBMIT_DESIGN_ASSESSMENT,
    input,
  );
  return res.submitAgentDesignAssessment;
}

/** Get the row; start one only when get returns null. A PENDING row is reused. */
export async function loadOrStartDesignAssessment(projectId: string): Promise<DesignAssessment> {
  const existing = await getDesignAssessment(projectId);
  return existing ?? startDesignAssessment(projectId);
}
