/**
 * App routing: /cost opens the Cost page (CIT-845).
 *
 * The cost views moved from the dashboard to their own page and route. All
 * pages are stubbed; the real App component (route table) is under test.
 */

import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { MemoryRouter } from 'react-router-dom';

// --- Chrome / infrastructure stubs ---
jest.mock('@/components/AuthScreen', () => ({
  AuthScreen: () => <div data-testid="auth-screen" />,
}));
jest.mock('@/components/AppLayout', () => ({
  AppLayout: ({ children }: React.PropsWithChildren<unknown>) => <div data-testid="layout">{children}</div>,
}));
jest.mock('@/components/ui/sonner', () => ({ Toaster: () => null }));
jest.mock('@/components/ui/tooltip', () => ({
  TooltipProvider: ({ children }: React.PropsWithChildren<unknown>) => <>{children}</>,
}));
jest.mock('@/contexts/OrganizationContext', () => ({
  OrganizationProvider: ({ children }: React.PropsWithChildren<unknown>) => <>{children}</>,
  useOrganization: () => ({ selectedOrganization: 'org-1' }),
}));
jest.mock('@/services', () => ({
  serverService: {
    getCurrentUser: jest.fn().mockResolvedValue({ name: 'Test User' }),
    signOut: jest.fn().mockResolvedValue(undefined),
  },
}));

// --- Page stubs ---
const stubPage = (testId: string) => () => <div data-testid={testId} />;

jest.mock('@/pages/Dashboard', () => ({ Dashboard: stubPage('page-dashboard') }));
jest.mock('@/pages/Team', () => ({ Team: stubPage('page-team') }));
jest.mock('@/pages/IntakeRequests', () => ({ IntakeRequests: stubPage('page-intake') }));
jest.mock('@/pages/AgentCatalog', () => ({ AgentCatalog: stubPage('page-catalog') }));
jest.mock('@/pages/AgentTools', () => ({ Tools: stubPage('page-tools') }));
jest.mock('@/pages/ModelConfiguration', () => ({ ModelConfiguration: stubPage('page-models') }));
jest.mock('@/pages/Integrations', () => ({ Integrations: stubPage('page-integrations') }));
jest.mock('@/pages/DataStores', () => ({ DataStores: stubPage('page-datastores') }));
jest.mock('@/pages/AgentApps', () => ({ AgentApps: stubPage('page-agent-apps') }));
jest.mock('@/pages/ImplementationPage', () => ({ ImplementationPage: stubPage('page-impl') }));
jest.mock('@/pages/PublishConfirmationScreen', () => ({
  PublishConfirmationScreen: stubPage('page-publish-confirm'),
}));
jest.mock('@/pages/AppApiDashboard', () => ({ AppApiDashboard: stubPage('page-api-dashboard') }));
jest.mock('@/pages/AppBuilderWizard', () => ({ AppBuilderWizard: stubPage('page-app-builder') }));
jest.mock('@/pages/governance/Overview', () => ({ GovernanceOverview: stubPage('page-gov') }));
jest.mock('@/pages/governance/Ledger', () => ({ GovernanceLedger: stubPage('page-gov-ledger') }));
jest.mock('@/pages/governance/ReconcilerDrift', () => ({
  GovernanceReconcilerDrift: stubPage('page-gov-reconciler'),
}));
jest.mock('@/pages/governance/Rollout', () => ({ GovernanceRollout: stubPage('page-gov-rollout') }));
jest.mock('@/pages/governance/Mismatches', () => ({
  GovernanceMismatches: stubPage('page-gov-mismatches'),
}));
jest.mock('@/pages/governance/Escalations', () => ({
  GovernanceEscalations: stubPage('page-gov-escalations'),
}));
jest.mock('@/pages/governance/Tracer', () => ({ GovernanceTracer: stubPage('page-gov-tracer') }));
jest.mock('@/pages/governance/Graph', () => ({ GovernanceGraph: stubPage('page-gov-graph') }));
jest.mock('@/pages/governance/Constitution', () => ({
  GovernanceConstitution: stubPage('page-gov-constitution'),
}));
jest.mock('@/pages/governance/CaseLaw', () => ({ GovernanceCaseLaw: stubPage('page-gov-caselaw') }));
jest.mock('@/pages/governance/D4Retrospective', () => ({
  GovernanceD4Retrospective: stubPage('page-gov-d4'),
}));
jest.mock('@/pages/governance/IamTrustPath', () => ({
  GovernanceIamTrustPath: stubPage('page-gov-iam'),
}));

jest.mock('@/pages/AgenticStudio', () => ({ AgenticStudio: stubPage('page-agentic-studio') }));
jest.mock('@/pages/AppDetailView', () => ({ AppDetailView: stubPage('page-app-detail') }));

jest.mock('@/pages/Cost', () => ({ Cost: stubPage('page-cost') }));

import App from '../App';

function renderAppAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>
  );
}

describe('App routing for the Cost page', () => {
  it('renders the Cost page at /cost', async () => {
    renderAppAt('/cost');

    expect(await screen.findByTestId('page-cost')).toBeInTheDocument();
    expect(screen.queryByTestId('page-dashboard')).not.toBeInTheDocument();
  });

  it('still renders the dashboard at /dashboard and leaves other URLs where they were', async () => {
    renderAppAt('/dashboard');

    expect(await screen.findByTestId('page-dashboard')).toBeInTheDocument();
    expect(screen.queryByTestId('page-cost')).not.toBeInTheDocument();
  });
});
