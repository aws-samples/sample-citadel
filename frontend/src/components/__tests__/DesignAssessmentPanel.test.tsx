/**
 * DesignAssessmentPanel tests (CIT-735, PR 3 of 3): status chip, role-gated
 * action that opens the form, and the read-only completed view.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';
import { DesignAssessmentPanel } from '../DesignAssessmentPanel';
import type { DesignAssessment } from '../../services/designAssessmentService';

const mockGet = jest.fn();
const mockStart = jest.fn();
const mockSubmit = jest.fn();
jest.mock('../../services/designAssessmentService', () => ({
  getDesignAssessment: (...a: unknown[]) => mockGet(...a),
  startDesignAssessment: (...a: unknown[]) => mockStart(...a),
  submitDesignAssessment: (...a: unknown[]) => mockSubmit(...a),
  loadOrStartDesignAssessment: async (projectId: string) =>
    (await mockGet(projectId)) ?? mockStart(projectId),
}));

let mockCurrentUser: { userId: string; role?: string } | null = null;
jest.mock('../../contexts/OrganizationContext', () => ({
  useOrganization: () => ({ currentUser: mockCurrentUser }),
}));

const MESSAGE = 'Ask an architect or project manager to complete the design assessment';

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

const completed = row({
  archetype: 'MONOLITHIC_DB',
  archetypeConfidence: 0.8,
  archetypeStatus: 'CLASSIFIED',
  dimensionRanking: [
    { dimension: 'CODE', rank: 1, rationale: 'r-code' },
    { dimension: 'DATA', rank: 2, rationale: 'r-data' },
    { dimension: 'INTEGRATION', rank: 3, rationale: 'r-int' },
    { dimension: 'INFRASTRUCTURE', rank: 4, rationale: 'r-infra' },
  ],
  accessibleDataSources: ['orders db'],
  primaryRiskAreas: ['pii'],
  completedAt: '2026-01-02T00:00:00Z',
  completedBy: 'user-b',
});

beforeEach(() => {
  jest.clearAllMocks();
  mockCurrentUser = { userId: 'user-a', role: 'architect' };
});

describe('DesignAssessmentPanel status chip', () => {
  it('shows "No assessment" when the Project has no row', async () => {
    mockGet.mockResolvedValue(null);
    render(<DesignAssessmentPanel projectId="p-1" />);
    expect(await screen.findByText('No assessment')).toBeInTheDocument();
  });

  it('shows "In progress" for a started row that is not completed', async () => {
    mockGet.mockResolvedValue(row());
    render(<DesignAssessmentPanel projectId="p-1" />);
    expect(await screen.findByText('In progress')).toBeInTheDocument();
  });

  it('shows "Completed" for a completed row', async () => {
    mockGet.mockResolvedValue(completed);
    render(<DesignAssessmentPanel projectId="p-1" />);
    expect(await screen.findByText('Completed')).toBeInTheDocument();
  });

  it('reads only; get is called once and start is not called on mount', async () => {
    mockGet.mockResolvedValue(null);
    render(<DesignAssessmentPanel projectId="p-1" />);
    await screen.findByText('No assessment');
    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(mockStart).not.toHaveBeenCalled();
  });
});

describe('DesignAssessmentPanel action', () => {
  it.each(['architect', 'project_manager', 'admin'])('%s can open the form', async (role) => {
    mockCurrentUser = { userId: 'user-a', role };
    mockGet.mockResolvedValue(null);
    mockStart.mockResolvedValue(row());
    const user = userEvent.setup();
    render(<DesignAssessmentPanel projectId="p-1" />);
    await screen.findByText('No assessment');
    expect(screen.queryByText(MESSAGE)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Complete design assessment' }));
    expect(await screen.findByLabelText('Archetype')).toBeInTheDocument();
    expect(mockStart).toHaveBeenCalledWith('p-1');
  });

  it('a developer sees the action disabled with the message, and the form does not open', async () => {
    mockCurrentUser = { userId: 'user-d', role: 'developer' };
    mockGet.mockResolvedValue(null);
    render(<DesignAssessmentPanel projectId="p-1" />);
    await screen.findByText('No assessment');
    const button = screen.getByRole('button', { name: 'Complete design assessment' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).not.toBeDisabled(); // stays focusable for keyboard and screen reader users
    expect(button).toHaveAccessibleDescription(MESSAGE);
    expect(screen.getByText(MESSAGE)).toBeInTheDocument();
    button.focus();
    expect(button).toHaveFocus();
    fireEvent.click(button);
    expect(screen.queryByLabelText('Archetype')).toBeNull();
    expect(mockStart).not.toHaveBeenCalled();
  });

  it('a user with no role sees the action disabled', async () => {
    mockCurrentUser = null;
    mockGet.mockResolvedValue(null);
    render(<DesignAssessmentPanel projectId="p-1" />);
    await screen.findByText('No assessment');
    expect(screen.getByRole('button', { name: 'Complete design assessment' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('the chip turns to Completed and the action to View after a submit in the form', async () => {
    mockGet.mockResolvedValue(row());
    mockSubmit.mockResolvedValue(completed);
    const user = userEvent.setup();
    render(<DesignAssessmentPanel projectId="p-1" />);
    await screen.findByText('In progress');
    await user.click(screen.getByRole('button', { name: 'Continue design assessment' }));
    await screen.findByLabelText('Archetype');
    await user.selectOptions(screen.getByLabelText('Archetype'), 'MONOLITHIC_DB');
    for (const [i, d] of ['Code', 'Data', 'Integration', 'Infrastructure'].entries()) {
      await user.selectOptions(screen.getByLabelText(`Rank for ${d}`), String(i + 1));
      await user.type(screen.getByLabelText(`Rationale for ${d}`), `because ${d}`);
    }
    await user.type(screen.getByLabelText('Data source 1'), 'orders db');
    await user.type(screen.getByLabelText('Risk area 1'), 'pii');
    await user.click(screen.getByRole('button', { name: 'Review and submit' }));
    await user.click(screen.getByRole('button', { name: 'Submit assessment' }));
    await screen.findByRole('heading', { name: 'Design assessment completed' });
    expect(mockSubmit).toHaveBeenCalledTimes(1);
    await user.keyboard('{Escape}');
    expect(await screen.findByText('Completed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'View design assessment' })).toBeInTheDocument();
  });
});

describe('DesignAssessmentPanel completed view', () => {
  it('shows the read-only summary with who submitted it and when, for any role', async () => {
    mockCurrentUser = { userId: 'user-d', role: 'developer' };
    mockGet.mockResolvedValue(completed);
    const user = userEvent.setup();
    render(<DesignAssessmentPanel projectId="p-1" />);
    await screen.findByText('Completed');
    expect(screen.queryByText(MESSAGE)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'View design assessment' }));
    expect(await screen.findByRole('heading', { name: 'Design assessment completed' })).toBeInTheDocument();
    expect(screen.getByText('r-infra')).toBeInTheDocument();
    expect(screen.getByText(/Submitted by/)).toHaveTextContent('user-b');
    expect(screen.getByText(new Date('2026-01-02T00:00:00Z').toLocaleString())).toBeInTheDocument();
    expect(mockStart).not.toHaveBeenCalled();
  });

  it('shows a status error when the lookup fails, without a role message', async () => {
    mockGet.mockRejectedValue(new Error('boom'));
    render(<DesignAssessmentPanel projectId="p-1" />);
    await waitFor(() => expect(screen.getByText('Status unavailable')).toBeInTheDocument());
  });
});
