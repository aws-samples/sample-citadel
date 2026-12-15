/**
 * designAssessmentRoleGate tests (CIT-735, PR 3 of 3). The helper mirrors the
 * backend grant assessment:submit (backend/src/utils/auth.ts): architect,
 * project_manager, and admin by bypass.
 */
import {
  DESIGN_ASSESSMENT_DISABLED_MESSAGE,
  canSubmitDesignAssessment,
} from '../designAssessmentRoleGate';

describe('canSubmitDesignAssessment', () => {
  it.each(['architect', 'project_manager', 'admin'])('allows %s', (role) => {
    expect(canSubmitDesignAssessment([role])).toBe(true);
  });

  it.each(['developer', 'viewer', 'org-admin', 'Architect', ''])('refuses %p', (role) => {
    expect(canSubmitDesignAssessment([role])).toBe(false);
  });

  it('allows when any role qualifies', () => {
    expect(canSubmitDesignAssessment(['developer', 'architect'])).toBe(true);
  });

  it('refuses null, undefined and an empty list', () => {
    expect(canSubmitDesignAssessment(null)).toBe(false);
    expect(canSubmitDesignAssessment(undefined)).toBe(false);
    expect(canSubmitDesignAssessment([])).toBe(false);
  });

  it('names who to ask in the disabled message', () => {
    expect(DESIGN_ASSESSMENT_DISABLED_MESSAGE).toBe(
      'Ask an architect or project manager to complete the design assessment',
    );
  });
});
