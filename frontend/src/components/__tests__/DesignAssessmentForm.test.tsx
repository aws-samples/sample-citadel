/**
 * DesignAssessmentForm tests (CIT-735, PR 2 of 3).
 *
 * Covers the open flow (get, start only on null, PENDING reused, completed
 * read-only), submit gating, field-level messages, the confirm step, the
 * per-user draft, and server errors.
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';
import { DesignAssessmentForm } from '../DesignAssessmentForm';
import type { DesignAssessment } from '../../services/designAssessmentService';
import { designAssessmentDraftKey } from '../../utils/userScopedStorage';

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

let mockCurrentUser: { userId: string } | null = { userId: 'user-a' };
jest.mock('../../contexts/OrganizationContext', () => ({
  useOrganization: () => ({ currentUser: mockCurrentUser }),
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

const DIMS = ['Code', 'Data', 'Integration', 'Infrastructure'];

async function renderOpen(props: Partial<React.ComponentProps<typeof DesignAssessmentForm>> = {}) {
  const user = userEvent.setup();
  const utils = render(<DesignAssessmentForm projectId="p-1" {...props} />);
  await screen.findByLabelText('Archetype');
  return { user, ...utils };
}

async function fillValid(user: ReturnType<typeof userEvent.setup>) {
  await user.selectOptions(screen.getByLabelText('Archetype'), 'MONOLITHIC_DB');
  for (const [i, d] of DIMS.entries()) {
    await user.selectOptions(screen.getByLabelText(`Rank for ${d}`), String(i + 1));
    await user.type(screen.getByLabelText(`Rationale for ${d}`), `  because ${d}  `);
  }
  await user.type(screen.getByLabelText('Data source 1'), '  orders db ');
  await user.type(screen.getByLabelText('Risk area 1'), ' pii  ');
}

const reviewButton = () => screen.getByRole('button', { name: 'Review and submit' });

beforeEach(() => {
  mockGet.mockReset().mockResolvedValue(null);
  mockStart.mockReset().mockResolvedValue(row());
  mockSubmit.mockReset();
  mockCurrentUser = { userId: 'user-a' };
  localStorage.clear();
});

describe('open flow', () => {
  it('calls start only when get returns null', async () => {
    await renderOpen();
    expect(mockGet).toHaveBeenCalledWith('p-1');
    expect(mockStart).toHaveBeenCalledTimes(1);
  });

  it('reuses a PENDING row without calling start', async () => {
    mockGet.mockResolvedValue(row());
    await renderOpen();
    expect(mockStart).not.toHaveBeenCalled();
  });

  it('shows a completed row read-only', async () => {
    mockGet.mockResolvedValue(
      row({
        archetype: 'HYBRID_IT_OT',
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
      }),
    );
    render(<DesignAssessmentForm projectId="p-1" />);
    expect(await screen.findByRole('heading', { name: 'Design assessment completed' })).toBeInTheDocument();
    expect(screen.getByText('r-infra')).toBeInTheDocument();
    expect(screen.getByText('orders db')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(mockStart).not.toHaveBeenCalled();
  });

  it('shows an error with a retry when the load fails', async () => {
    mockGet.mockRejectedValueOnce(new Error('network down'));
    const user = userEvent.setup();
    render(<DesignAssessmentForm projectId="p-1" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('network down');
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByLabelText('Archetype')).toBeInTheDocument();
  });
});

describe('submit gating', () => {
  it('stays disabled until every required input is valid', async () => {
    const { user } = await renderOpen();
    expect(reviewButton()).toBeDisabled();

    await user.selectOptions(screen.getByLabelText('Archetype'), 'MONOLITHIC_DB');
    for (const [i, d] of DIMS.entries()) {
      // Three distinct ranks plus a duplicate must not enable it.
      await user.selectOptions(screen.getByLabelText(`Rank for ${d}`), String(Math.min(i + 1, 3)));
      await user.type(screen.getByLabelText(`Rationale for ${d}`), 'why');
    }
    await user.type(screen.getByLabelText('Data source 1'), 'orders db');
    await user.type(screen.getByLabelText('Risk area 1'), 'pii');
    expect(reviewButton()).toBeDisabled();

    await user.selectOptions(screen.getByLabelText('Rank for Infrastructure'), '4');
    expect(reviewButton()).toBeEnabled();
  });

  it.each([
    ['archetype', async (u: ReturnType<typeof userEvent.setup>) => u.selectOptions(screen.getByLabelText('Archetype'), '')],
    ['a rationale', async (u: ReturnType<typeof userEvent.setup>) => u.clear(screen.getByLabelText('Rationale for Data'))],
    ['the data source', async (u: ReturnType<typeof userEvent.setup>) => u.clear(screen.getByLabelText('Data source 1'))],
    ['the risk area', async (u: ReturnType<typeof userEvent.setup>) => u.clear(screen.getByLabelText('Risk area 1'))],
  ])('is disabled again when %s is removed', async (_name, undo) => {
    const { user } = await renderOpen();
    await fillValid(user);
    expect(reviewButton()).toBeEnabled();
    await undo(user);
    expect(reviewButton()).toBeDisabled();
  });
});

describe('field-level messages', () => {
  it('names a duplicate rank on both dimensions and marks them invalid', async () => {
    const { user } = await renderOpen();
    await user.selectOptions(screen.getByLabelText('Rank for Code'), '2');
    await user.selectOptions(screen.getByLabelText('Rank for Data'), '2');
    const select = screen.getByLabelText('Rank for Data');
    expect(select).toHaveAttribute('aria-invalid', 'true');
    const describedBy = select.getAttribute('aria-describedby')!;
    expect(document.getElementById(describedBy)).toHaveTextContent('Rank 2 is used more than once. Use each rank once.');
    expect(screen.getByLabelText('Rank for Code')).toHaveAttribute('aria-invalid', 'true');
  });

  it('shows the confidence, blank entry, long entry and long rationale messages', async () => {
    const { user } = await renderOpen();
    await user.type(screen.getByLabelText(/^Confidence/), '1.5');
    expect(screen.getByText('Confidence must be a number from 0 to 1.')).toBeInTheDocument();

    const entry = screen.getByLabelText('Data source 1');
    await user.type(entry, ' ');
    expect(screen.getByText('Entry must not be empty.')).toBeInTheDocument();
    fireEvent.change(entry, { target: { value: 'x'.repeat(201) } });
    expect(screen.getByText('Entry must be at most 200 characters.')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Rationale for Code'), { target: { value: 'x'.repeat(2001) } });
    expect(screen.getByText('Rationale must be at most 2000 characters.')).toBeInTheDocument();
  });

  it('shows the list messages for no entries and for too many', async () => {
    const { user } = await renderOpen();
    await user.click(screen.getByRole('button', { name: 'Remove data source 1' }));
    expect(screen.getByText('Add at least one data source.')).toBeInTheDocument();

    for (let i = 0; i < 21; i++) {
      await user.click(screen.getByRole('button', { name: 'Add risk area' }));
    }
    expect(screen.getByText('Add at most 20 entries.')).toBeInTheDocument();
  });

  it('announces messages as alerts', async () => {
    const { user } = await renderOpen();
    await user.selectOptions(screen.getByLabelText('Archetype'), 'MONOLITHIC_DB');
    await user.selectOptions(screen.getByLabelText('Archetype'), '');
    expect(screen.getByText('Choose an archetype.')).toHaveAttribute('role', 'alert');
  });
});

describe('confirm step and submit', () => {
  it('asks for confirmation, then sends the trimmed input', async () => {
    mockSubmit.mockResolvedValue(row({ completedAt: '2026-01-02T00:00:00Z', archetype: 'MONOLITHIC_DB' }));
    const onSubmitted = jest.fn();
    const { user } = await renderOpen({ onSubmitted });
    await fillValid(user);
    await user.type(screen.getByLabelText(/^Confidence/), ' 0.6 ');

    await user.click(reviewButton());
    const confirm = screen.getByRole('group', { name: 'Submit this assessment?' });
    expect(within(confirm).getByText('This assessment cannot be changed after you submit it.')).toBeInTheDocument();
    expect(mockSubmit).not.toHaveBeenCalled();

    await user.click(within(confirm).getByRole('button', { name: 'Submit assessment' }));
    await waitFor(() => expect(mockSubmit).toHaveBeenCalledTimes(1));
    expect(mockSubmit).toHaveBeenCalledWith({
      projectId: 'p-1',
      archetype: 'MONOLITHIC_DB',
      archetypeConfidence: 0.6,
      dimensionRanking: [
        { dimension: 'CODE', rank: 1, rationale: 'because Code' },
        { dimension: 'DATA', rank: 2, rationale: 'because Data' },
        { dimension: 'INTEGRATION', rank: 3, rationale: 'because Integration' },
        { dimension: 'INFRASTRUCTURE', rank: 4, rationale: 'because Infrastructure' },
      ],
      accessibleDataSources: ['orders db'],
      primaryRiskAreas: ['pii'],
    });
    expect(onSubmitted).toHaveBeenCalledWith(expect.objectContaining({ completedAt: '2026-01-02T00:00:00Z' }));
  });

  it('goes back to editing without submitting and keeps the input', async () => {
    const { user } = await renderOpen();
    await fillValid(user);
    await user.click(reviewButton());
    await user.click(screen.getByRole('button', { name: 'Back to editing' }));
    expect(mockSubmit).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Data source 1')).toHaveValue('  orders db ');
  });

  it('moves focus to the confirm step', async () => {
    const { user } = await renderOpen();
    await fillValid(user);
    await user.click(reviewButton());
    expect(screen.getByRole('group', { name: 'Submit this assessment?' })).toHaveFocus();
  });

  it('shows a server validation error and keeps the form and the draft', async () => {
    mockSubmit.mockRejectedValue(new Error('ValidationError: accessibleDataSources entries must be non-empty strings'));
    const { user } = await renderOpen();
    await fillValid(user);
    await user.click(reviewButton());
    await user.click(screen.getByRole('button', { name: 'Submit assessment' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'ValidationError: accessibleDataSources entries must be non-empty strings',
    );
    expect(screen.getByLabelText('Data source 1')).toBeInTheDocument();
    expect(localStorage.getItem(designAssessmentDraftKey('user-a', 'p-1'))).not.toBeNull();
  });
});

describe('draft', () => {
  it('survives a remount', async () => {
    const first = await renderOpen();
    await first.user.type(first.getByLabelText('Data source 1'), 'orders db');
    await first.user.selectOptions(first.getByLabelText('Archetype'), 'HYBRID_IT_OT');
    first.unmount();

    await renderOpen();
    expect(screen.getByLabelText('Data source 1')).toHaveValue('orders db');
    expect(screen.getByLabelText('Archetype')).toHaveValue('HYBRID_IT_OT');
  });

  it('is kept per user and per Project', async () => {
    const first = await renderOpen();
    await first.user.type(first.getByLabelText('Data source 1'), 'orders db');
    first.unmount();

    mockCurrentUser = { userId: 'user-b' };
    const other = await renderOpen();
    expect(screen.getByLabelText('Data source 1')).toHaveValue('');
    other.unmount();

    mockCurrentUser = { userId: 'user-a' };
    render(<DesignAssessmentForm projectId="p-2" />);
    expect(await screen.findByLabelText('Data source 1')).toHaveValue('');
  });

  it('is cleared after a successful submit', async () => {
    mockSubmit.mockResolvedValue(row({ completedAt: '2026-01-02T00:00:00Z' }));
    const { user } = await renderOpen();
    await fillValid(user);
    expect(localStorage.getItem(designAssessmentDraftKey('user-a', 'p-1'))).not.toBeNull();
    await user.click(reviewButton());
    await user.click(screen.getByRole('button', { name: 'Submit assessment' }));
    await screen.findByRole('heading', { name: 'Design assessment completed' });
    expect(localStorage.getItem(designAssessmentDraftKey('user-a', 'p-1'))).toBeNull();
  });
});
