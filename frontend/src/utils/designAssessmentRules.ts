/**
 * Input rules for the design-assessment form (CIT-735). They mirror the server
 * rules in backend/src/lambda/agent-design-assessment-resolver.ts: keep the
 * limits below equal to MAX_LIST_ENTRIES, MAX_ENTRY_LENGTH and
 * MAX_RATIONALE_LENGTH there. The server stays the authority.
 */
import type {
  FourDimension,
  GovernanceArchetype,
  SubmitDesignAssessmentInput,
} from '../services/designAssessmentService';

export const MAX_LIST_ENTRIES = 20;
export const MAX_ENTRY_LENGTH = 200;
export const MAX_RATIONALE_LENGTH = 2000;

export const ARCHETYPES: ReadonlyArray<{ value: GovernanceArchetype; label: string }> = [
  { value: 'MONOLITHIC_DB', label: 'Monolithic database' },
  { value: 'ENTERPRISE_APP_SPRAWL', label: 'Enterprise application sprawl' },
  { value: 'HYBRID_IT_OT', label: 'Hybrid IT and OT' },
];

export const DIMENSIONS: ReadonlyArray<{ value: FourDimension; label: string }> = [
  { value: 'CODE', label: 'Code' },
  { value: 'DATA', label: 'Data' },
  { value: 'INTEGRATION', label: 'Integration' },
  { value: 'INFRASTRUCTURE', label: 'Infrastructure' },
];

export const RANKS = [1, 2, 3, 4] as const;

export interface DimensionEntry {
  dimension: FourDimension;
  rank: number | null;
  rationale: string;
}

export interface FormValues {
  archetype: GovernanceArchetype | '';
  /** Raw text; blank means "not given". */
  confidence: string;
  dimensions: DimensionEntry[];
  dataSources: string[];
  riskAreas: string[];
}

export interface ListErrors {
  list?: string;
  entries: Array<string | undefined>;
}

export interface FormErrors {
  archetype?: string;
  confidence?: string;
  ranks: Partial<Record<FourDimension, string>>;
  rationales: Partial<Record<FourDimension, string>>;
  dataSources: ListErrors;
  riskAreas: ListErrors;
}

export function emptyFormValues(): FormValues {
  return {
    archetype: '',
    confidence: '',
    dimensions: DIMENSIONS.map((d) => ({ dimension: d.value, rank: null, rationale: '' })),
    dataSources: [''],
    riskAreas: [''],
  };
}

const NUMBER_TEXT = /^(?:\d+(?:\.\d*)?|\.\d+)$/;

function validateList(values: string[], noun: string): ListErrors {
  const errors: ListErrors = {
    entries: values.map((raw) => {
      const v = raw.trim();
      if (v.length === 0) return 'Entry must not be empty.';
      if (v.length > MAX_ENTRY_LENGTH) return `Entry must be at most ${MAX_ENTRY_LENGTH} characters.`;
      return undefined;
    }),
  };
  if (values.length === 0) errors.list = `Add at least one ${noun}.`;
  else if (values.length > MAX_LIST_ENTRIES) errors.list = `Add at most ${MAX_LIST_ENTRIES} entries.`;
  return errors;
}

export function validateForm(values: FormValues): { valid: boolean; errors: FormErrors } {
  const errors: FormErrors = {
    ranks: {},
    rationales: {},
    dataSources: validateList(values.dataSources, 'data source'),
    riskAreas: validateList(values.riskAreas, 'risk area'),
  };

  if (!values.archetype) errors.archetype = 'Choose an archetype.';

  const conf = values.confidence.trim();
  if (conf !== '') {
    const n = NUMBER_TEXT.test(conf) ? Number(conf) : NaN;
    if (!Number.isFinite(n) || n < 0 || n > 1) {
      errors.confidence = 'Confidence must be a number from 0 to 1.';
    }
  }

  for (const entry of values.dimensions) {
    if (entry.rank === null) {
      errors.ranks[entry.dimension] = 'Choose a rank from 1 to 4.';
    } else if (values.dimensions.filter((o) => o.rank === entry.rank).length > 1) {
      errors.ranks[entry.dimension] = `Rank ${entry.rank} is used more than once. Use each rank once.`;
    }
    const rationale = entry.rationale.trim();
    if (rationale.length === 0) errors.rationales[entry.dimension] = 'Enter a rationale.';
    else if (rationale.length > MAX_RATIONALE_LENGTH) {
      errors.rationales[entry.dimension] = `Rationale must be at most ${MAX_RATIONALE_LENGTH} characters.`;
    }
  }

  const valid =
    !errors.archetype &&
    !errors.confidence &&
    Object.keys(errors.ranks).length === 0 &&
    Object.keys(errors.rationales).length === 0 &&
    !errors.dataSources.list &&
    !errors.riskAreas.list &&
    errors.dataSources.entries.every((e) => !e) &&
    errors.riskAreas.entries.every((e) => !e);
  return { valid, errors };
}

/** The mutation variables for valid values: every text trimmed. */
export function buildSubmitInput(projectId: string, values: FormValues): SubmitDesignAssessmentInput {
  const input: SubmitDesignAssessmentInput = {
    projectId,
    archetype: values.archetype as GovernanceArchetype,
    dimensionRanking: values.dimensions.map((d) => ({
      dimension: d.dimension,
      rank: d.rank as number,
      rationale: d.rationale.trim(),
    })),
    accessibleDataSources: values.dataSources.map((s) => s.trim()),
    primaryRiskAreas: values.riskAreas.map((s) => s.trim()),
  };
  const conf = values.confidence.trim();
  if (conf !== '') input.archetypeConfidence = Number(conf);
  return input;
}

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string');

/** Read a stored draft; null when it is missing or not shaped like FormValues. */
export function parseDraft(raw: string | null): FormValues | null {
  if (!raw) return null;
  try {
    const d = JSON.parse(raw) as Partial<FormValues> | null;
    if (!d || typeof d !== 'object') return null;
    const archetypeOk = d.archetype === '' || ARCHETYPES.some((a) => a.value === d.archetype);
    const dimsOk =
      Array.isArray(d.dimensions) &&
      d.dimensions.length === DIMENSIONS.length &&
      d.dimensions.every(
        (e, i) =>
          e?.dimension === DIMENSIONS[i].value &&
          (e.rank === null || RANKS.includes(e.rank as 1)) &&
          typeof e.rationale === 'string',
      );
    if (
      !archetypeOk ||
      typeof d.confidence !== 'string' ||
      !dimsOk ||
      !isStringArray(d.dataSources) ||
      !isStringArray(d.riskAreas)
    ) {
      return null;
    }
    return d as FormValues;
  } catch {
    return null;
  }
}
