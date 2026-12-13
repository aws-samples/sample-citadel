/**
 * GovernanceLedger tests — custom-date-range picker (reviewer F1).
 *
 * Covers:
 *   1. Selecting `custom` reveals two date inputs.
 *   2. Setting from/to triggers a fetch with the correct `sinceTs`.
 *   3. from > to renders an inline error and prevents the fetch.
 *   4. The page opens with the heatmap's 7-day window, or with the window
 *      of the heatmap cell that was clicked (CIT-803).
 *
 * The shadcn `Select` is mocked with a context-driven button so jsdom
 * (which has no pointer-event support for the Radix portal) can drive
 * the mode change.
 */

import React from 'react';
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';

// `mockSearch` is the query string the page opens with (the heatmap's cell
// click navigates to /governance/ledger?sinceTs=...). Tests set it before render.
let mockSearch = '';
jest.mock('react-router-dom', () => ({
  useNavigate: () => jest.fn(),
  useSearchParams: () => [new URLSearchParams(mockSearch), jest.fn()],
}));

jest.mock('../../components/PageContainer', () => ({
  PageContainer: ({ children, className }: any) =>
    React.createElement('div', { className, 'data-testid': 'page-container' }, children),
}));

jest.mock('../../components/ui/skeleton', () => ({
  Skeleton: ({ className }: any) =>
    React.createElement('div', { 'data-testid': 'skeleton', className }),
}));

jest.mock('../../components/ui/button', () => ({
  Button: ({ children, onClick, disabled, asChild, ...rest }: any) => {
    if (asChild) return children;
    return React.createElement('button', { onClick, disabled, ...rest }, children);
  },
}));

jest.mock('../../components/ui/badge', () => ({
  Badge: ({ children, className }: any) =>
    React.createElement('span', { className }, children),
}));

jest.mock('../../components/ui/input', () => ({
  Input: (props: any) => React.createElement('input', props),
}));

jest.mock('../../components/ui/label', () => ({
  Label: ({ children, ...rest }: any) => React.createElement('label', rest, children),
}));

jest.mock('../../components/ui/sheet', () => ({
  Sheet: ({ children }: any) => React.createElement(React.Fragment, null, children),
  SheetContent: ({ children }: any) => React.createElement('div', null, children),
  SheetHeader: ({ children }: any) => React.createElement('div', null, children),
  SheetTitle: ({ children }: any) => React.createElement('div', null, children),
  SheetDescription: ({ children }: any) => React.createElement('div', null, children),
}));

jest.mock('../../components/ui/table', () => ({
  Table: ({ children }: any) => React.createElement('table', null, children),
  TableBody: ({ children }: any) => React.createElement('tbody', null, children),
  TableCell: ({ children, ...rest }: any) =>
    React.createElement('td', rest, children),
  TableHead: ({ children }: any) => React.createElement('th', null, children),
  TableHeader: ({ children }: any) => React.createElement('thead', null, children),
  TableRow: ({ children, onClick }: any) =>
    React.createElement('tr', { onClick }, children),
}));

jest.mock('../../components/ui/select', () => {
  const ReactInside = require('react');
  const Ctx = ReactInside.createContext({
    value: undefined,
    onValueChange: () => {
      /* noop */
    },
  });
  return {
    Select: ({ value, onValueChange, children }: any) =>
      ReactInside.createElement(
        Ctx.Provider,
        { value: { value, onValueChange } },
        children,
      ),
    SelectTrigger: ({ children, className }: any) =>
      ReactInside.createElement('div', { className }, children),
    SelectValue: () => null,
    SelectContent: ({ children }: any) =>
      ReactInside.createElement(ReactInside.Fragment, null, children),
    SelectItem: ({ value, children }: any) => {
      const ctx = ReactInside.useContext(Ctx);
      return ReactInside.createElement(
        'button',
        {
          type: 'button',
          role: 'option',
          'data-value': value,
          'data-active': ctx.value === value ? 'true' : 'false',
          onClick: () => ctx.onValueChange?.(value),
        },
        children,
      );
    },
  };
});

jest.mock('../../services/governanceService', () => ({
  governanceService: {
    listGovernanceFindings: jest.fn(),
    getGovernanceFinding: jest.fn(),
  },
}));

import { governanceService } from '../../services/governanceService';
import { GovernanceLedger } from '../../pages/governance/Ledger';

function pickRange(label: string) {
  // `Select` mocks render every SelectItem as a role="option" button. The
  // range options have unique labels (Last 24h / Last 7d / ... / Custom),
  // so a label match is enough.
  const all = screen.getAllByRole('option');
  const target = all.find((el) => el.textContent === label);
  if (!target) {
    throw new Error(`No SelectItem with text "${label}"`);
  }
  fireEvent.click(target);
}

describe('GovernanceLedger custom date range', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (governanceService.listGovernanceFindings as jest.Mock).mockResolvedValue({
      items: [],
      nextCursor: null,
    });
  });

  it('reveals two date inputs when "Custom" is selected', async () => {
    await act(async () => {
      render(React.createElement(GovernanceLedger));
    });

    await waitFor(() => {
      expect(governanceService.listGovernanceFindings).toHaveBeenCalled();
    });

    // Default range is 7d — no date inputs yet.
    expect(screen.queryByTestId('ledger-custom-from')).toBeNull();
    expect(screen.queryByTestId('ledger-custom-to')).toBeNull();

    await act(async () => {
      pickRange('Custom');
    });

    expect(screen.getByTestId('ledger-custom-from')).toBeInTheDocument();
    expect(screen.getByTestId('ledger-custom-to')).toBeInTheDocument();
  });

  it('refetches with sinceTs derived from the custom from-date', async () => {
    await act(async () => {
      render(React.createElement(GovernanceLedger));
    });

    await waitFor(() => {
      expect(governanceService.listGovernanceFindings).toHaveBeenCalled();
    });

    await act(async () => {
      pickRange('Custom');
    });

    // Discard the calls made up to and including the auto-seeded custom
    // range — we want to assert solely on the fetch triggered by the
    // user's explicit `from` change.
    (governanceService.listGovernanceFindings as jest.Mock).mockClear();

    const fromValue = '2026-05-01T00:00';
    const expectedSinceTs = Math.floor(new Date(fromValue).getTime() / 1000);

    await act(async () => {
      fireEvent.change(screen.getByTestId('ledger-custom-from'), {
        target: { value: fromValue },
      });
    });

    await waitFor(() => {
      expect(governanceService.listGovernanceFindings).toHaveBeenCalled();
    });

    const calls = (governanceService.listGovernanceFindings as jest.Mock).mock.calls;
    const lastArgs = calls[calls.length - 1][0];
    expect(lastArgs.sinceTs).toBe(expectedSinceTs);
  });

  it('renders an inline error and skips the fetch when from > to', async () => {
    await act(async () => {
      render(React.createElement(GovernanceLedger));
    });

    await waitFor(() => {
      expect(governanceService.listGovernanceFindings).toHaveBeenCalled();
    });

    await act(async () => {
      pickRange('Custom');
    });

    // Wait for the auto-seeded custom range to settle, then clear the
    // call log so we can prove the bad-range update yields zero new
    // service calls.
    await waitFor(() => {
      expect(governanceService.listGovernanceFindings).toHaveBeenCalled();
    });
    (governanceService.listGovernanceFindings as jest.Mock).mockClear();

    // Default `to` was seeded to "now". Push `from` forward so from > to.
    await act(async () => {
      fireEvent.change(screen.getByTestId('ledger-custom-from'), {
        target: { value: '2099-01-01T00:00' },
      });
    });

    expect(screen.getByTestId('ledger-custom-error')).toBeInTheDocument();
    expect(governanceService.listGovernanceFindings).not.toHaveBeenCalled();
  });
});

function firstFetchArgs() {
  const calls = (governanceService.listGovernanceFindings as jest.Mock).mock.calls;
  return calls[0][0];
}

describe('GovernanceLedger opening window (agrees with the heatmap)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSearch = '';
    (governanceService.listGovernanceFindings as jest.Mock).mockResolvedValue({
      items: [],
      nextCursor: null,
    });
  });

  async function open() {
    await act(async () => {
      render(React.createElement(GovernanceLedger));
    });
    await waitFor(() => {
      expect(governanceService.listGovernanceFindings).toHaveBeenCalled();
    });
  }

  it('defaults to the heatmap window of 7 days, not 24 hours', async () => {
    const before = Math.floor(Date.now() / 1000);
    await open();

    const { sinceTs, decision } = firstFetchArgs();
    expect(decision).toBeNull();
    expect(sinceTs).toBeGreaterThanOrEqual(before - 7 * 86_400);
    expect(sinceTs).toBeLessThanOrEqual(before - 7 * 86_400 + 5);
    const sevenDays = screen
      .getAllByRole('option')
      .find((el) => el.textContent === 'Last 7d');
    expect(sevenDays?.getAttribute('data-active')).toBe('true');
  });

  it('opens with the window and decision of the clicked heatmap cell', async () => {
    const since = 1_797_000_000 - (1_797_000_000 % 3600);
    mockSearch = `sinceTs=${since}&untilTs=${since + 3600}&decision=deny`;

    await open();

    const args = firstFetchArgs();
    expect(args.sinceTs).toBe(since);
    expect(args.decision).toBe('deny');
    // The window is shown in the custom range pickers, to the minute.
    const from = screen.getByTestId('ledger-custom-from') as HTMLInputElement;
    const to = screen.getByTestId('ledger-custom-to') as HTMLInputElement;
    expect(Math.floor(new Date(from.value).getTime() / 1000)).toBe(since);
    expect(Math.floor(new Date(to.value).getTime() / 1000)).toBe(since + 3600);
  });

  it('hides rows after the clicked cell window', async () => {
    const since = 1_797_000_000 - (1_797_000_000 % 3600);
    mockSearch = `sinceTs=${since}&untilTs=${since + 3600}&decision=deny`;
    (governanceService.listGovernanceFindings as jest.Mock).mockResolvedValue({
      items: [
        finding({ findingId: 'in-window', requestingAgent: 'agent-in-window', decision: 'deny', timestamp: since + 60 }),
        finding({ findingId: 'after-window', requestingAgent: 'agent-after-window', decision: 'deny', timestamp: since + 7200 }),
      ],
      nextCursor: null,
    });

    await open();

    await waitFor(() => {
      expect(screen.getByText(/agent-in-window/)).toBeInTheDocument();
    });
    expect(screen.queryByText(/agent-after-window/)).toBeNull();
  });

  it('keeps the cell window and reads an unknown decision as all', async () => {
    mockSearch = 'sinceTs=1797000000&untilTs=1797003600&decision=bogus';

    await open();

    const args = firstFetchArgs();
    expect(args.sinceTs).toBe(1797000000);
    expect(args.decision).toBeNull();
  });

  it.each([
    ['a non-numeric sinceTs', 'sinceTs=abc&untilTs=10&decision=deny'],
    ['an until before since', 'sinceTs=2000&untilTs=1000'],
  ])('falls back to the 7-day default for %s', async (_label, query) => {
    mockSearch = query;
    const before = Math.floor(Date.now() / 1000);

    await open();

    const { sinceTs, decision } = firstFetchArgs();
    expect(decision).toBeNull();
    expect(sinceTs).toBeGreaterThanOrEqual(before - 7 * 86_400);
    expect(screen.queryByTestId('ledger-custom-from')).toBeNull();
  });
});

function finding(over: Record<string, unknown>) {
  return {
    findingId: 'f-1',
    workflowId: 'AUDIT#x#y',
    decision: 'permit',
    reason: 'r',
    requestingAgent: 'req',
    targetAgent: 'tgt',
    scopeEvaluated: null,
    contractEvaluated: null,
    escalationTarget: null,
    residualAuthorityDenial: null,
    timestamp: Math.floor(Date.now() / 1000),
    traceId: null,
    ...over,
  };
}

describe('GovernanceLedger scope display', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  async function renderWith(items: unknown[]) {
    (governanceService.listGovernanceFindings as jest.Mock).mockResolvedValue({
      items,
      nextCursor: null,
    });
    await act(async () => {
      render(React.createElement(GovernanceLedger));
    });
    await waitFor(() => {
      expect(screen.getAllByTestId('ledger-scope').length).toBe(items.length);
    });
  }

  it('shows a readable label for the app-delete and agent-delete scopes', async () => {
    await renderWith([
      finding({ findingId: 'f-app', scopeEvaluated: 'app-delete' }),
      finding({ findingId: 'f-agent', scopeEvaluated: 'agent-delete' }),
    ]);
    const cells = screen.getAllByTestId('ledger-scope');
    expect(cells[0]).toHaveTextContent('App deleted');
    expect(cells[0]).toHaveAttribute('title', 'app-delete');
    expect(cells[1]).toHaveTextContent('Agent deleted');
    expect(cells[1]).toHaveAttribute('title', 'agent-delete');
  });

  it('renders an unknown scope as its raw string instead of hiding the row', async () => {
    await renderWith([
      finding({ findingId: 'f-new', scopeEvaluated: 'some-future-scope' }),
    ]);
    const cell = screen.getByTestId('ledger-scope');
    expect(cell).toHaveTextContent('some-future-scope');
    expect(cell).toHaveAttribute('title', 'some-future-scope');
  });

  it('keeps showing existing scopes and contracts unchanged', async () => {
    await renderWith([
      finding({ findingId: 'f-a', scopeEvaluated: 'registry-approval' }),
      finding({ findingId: 'f-b', contractEvaluated: 'contract-7' }),
    ]);
    const cells = screen.getAllByTestId('ledger-scope');
    expect(cells[0]).toHaveTextContent('registry-approval');
    expect(cells[1]).toHaveTextContent('contract-7');
  });
});
