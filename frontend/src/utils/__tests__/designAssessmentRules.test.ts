/**
 * Client-side rules for the design-assessment form (CIT-735). They mirror the
 * server rules in backend/src/lambda/agent-design-assessment-resolver.ts.
 */
import {
  MAX_ENTRY_LENGTH,
  MAX_LIST_ENTRIES,
  MAX_RATIONALE_LENGTH,
  buildSubmitInput,
  emptyFormValues,
  parseDraft,
  validateForm,
  type FormValues,
} from '../designAssessmentRules';

function validValues(): FormValues {
  const v = emptyFormValues();
  v.archetype = 'MONOLITHIC_DB';
  v.dimensions = v.dimensions.map((d, i) => ({ ...d, rank: i + 1, rationale: `why ${d.dimension}` }));
  v.dataSources = ['orders db'];
  v.riskAreas = ['pii'];
  return v;
}

describe('limits', () => {
  it('match the server limits', () => {
    expect(MAX_LIST_ENTRIES).toBe(20);
    expect(MAX_ENTRY_LENGTH).toBe(200);
    expect(MAX_RATIONALE_LENGTH).toBe(2000);
  });
});

describe('validateForm', () => {
  it('rejects the empty form and accepts a complete one', () => {
    expect(validateForm(emptyFormValues()).valid).toBe(false);
    expect(validateForm(validValues()).valid).toBe(true);
  });

  it('asks for an archetype', () => {
    const v = validValues();
    v.archetype = '';
    expect(validateForm(v).errors.archetype).toBe('Choose an archetype.');
  });

  it.each(['abc', '1.5', '-0.1', '2', '1e1'])('refuses confidence %s', (c) => {
    const v = validValues();
    v.confidence = c;
    expect(validateForm(v).errors.confidence).toBe('Confidence must be a number from 0 to 1.');
  });

  it.each(['', '  ', '0', '0.5', '1', '.25'])('accepts confidence "%s"', (c) => {
    const v = validValues();
    v.confidence = c;
    expect(validateForm(v).errors.confidence).toBeUndefined();
  });

  it('asks for a rank on every dimension', () => {
    const v = validValues();
    v.dimensions[0].rank = null;
    const { errors, valid } = validateForm(v);
    expect(valid).toBe(false);
    expect(errors.ranks.CODE).toBe('Choose a rank from 1 to 4.');
  });

  it('flags every dimension that shares a rank', () => {
    const v = validValues();
    v.dimensions[1].rank = 1;
    const { errors } = validateForm(v);
    expect(errors.ranks.CODE).toBe('Rank 1 is used more than once. Use each rank once.');
    expect(errors.ranks.DATA).toBe('Rank 1 is used more than once. Use each rank once.');
    expect(errors.ranks.INTEGRATION).toBeUndefined();
  });

  it('requires a non-empty trimmed rationale', () => {
    const v = validValues();
    v.dimensions[2].rationale = '   ';
    expect(validateForm(v).errors.rationales.INTEGRATION).toBe('Enter a rationale.');
  });

  it('limits the rationale length after trimming', () => {
    const v = validValues();
    v.dimensions[3].rationale = ` ${'x'.repeat(MAX_RATIONALE_LENGTH)} `;
    expect(validateForm(v).valid).toBe(true);
    v.dimensions[3].rationale = 'x'.repeat(MAX_RATIONALE_LENGTH + 1);
    expect(validateForm(v).errors.rationales.INFRASTRUCTURE).toBe(
      `Rationale must be at most ${MAX_RATIONALE_LENGTH} characters.`,
    );
  });

  it.each([
    ['dataSources', 'data source'],
    ['riskAreas', 'risk area'],
  ] as const)('applies the list rules to %s', (field, noun) => {
    const v = validValues();
    v[field] = [];
    expect(validateForm(v).errors[field].list).toBe(`Add at least one ${noun}.`);

    v[field] = ['ok', '   '];
    expect(validateForm(v).errors[field].entries[1]).toBe('Entry must not be empty.');
    expect(validateForm(v).errors[field].entries[0]).toBeUndefined();

    v[field] = ['x'.repeat(MAX_ENTRY_LENGTH + 1)];
    expect(validateForm(v).errors[field].entries[0]).toBe(
      `Entry must be at most ${MAX_ENTRY_LENGTH} characters.`,
    );

    v[field] = Array.from({ length: MAX_LIST_ENTRIES + 1 }, (_, i) => `e${i}`);
    expect(validateForm(v).errors[field].list).toBe(`Add at most ${MAX_LIST_ENTRIES} entries.`);

    v[field] = Array.from({ length: MAX_LIST_ENTRIES }, (_, i) => `e${i}`);
    expect(validateForm(v).valid).toBe(true);
  });
});

describe('buildSubmitInput', () => {
  it('trims every text value and keeps all four dimensions', () => {
    const v = validValues();
    v.confidence = ' 0.75 ';
    v.dataSources = ['  orders db  '];
    v.riskAreas = [' pii '];
    v.dimensions[0].rationale = '  padded  ';
    const input = buildSubmitInput('p-1', v);
    expect(input).toEqual({
      projectId: 'p-1',
      archetype: 'MONOLITHIC_DB',
      archetypeConfidence: 0.75,
      dimensionRanking: [
        { dimension: 'CODE', rank: 1, rationale: 'padded' },
        { dimension: 'DATA', rank: 2, rationale: 'why DATA' },
        { dimension: 'INTEGRATION', rank: 3, rationale: 'why INTEGRATION' },
        { dimension: 'INFRASTRUCTURE', rank: 4, rationale: 'why INFRASTRUCTURE' },
      ],
      accessibleDataSources: ['orders db'],
      primaryRiskAreas: ['pii'],
    });
  });

  it('leaves archetypeConfidence out when it is blank', () => {
    expect('archetypeConfidence' in buildSubmitInput('p-1', validValues())).toBe(false);
  });
});

describe('parseDraft', () => {
  it('round-trips a stored draft', () => {
    const v = validValues();
    expect(parseDraft(JSON.stringify(v))).toEqual(v);
  });

  it.each([null, '', 'not json', '[]', '{"archetype":5}', '{"dimensions":"x"}'])(
    'returns null for %s',
    (raw) => {
      expect(parseDraft(raw)).toBeNull();
    },
  );
});
