/**
 * Integrations page, every failure path (CIT-829).
 *
 * Real page, real form, real card and real service. Only the Amplify transport
 * is replaced by a stand-in AppSync that answers with the error shape AppSync
 * returns (an object with an `errors` list, not an Error). Each failure must be
 * shown with the API's own message and announced as an alert.
 */
import React from 'react';
import { render, screen, act, within, fireEvent, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom';

interface MockProps extends Record<string, unknown> { children?: React.ReactNode }

jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children, open }: MockProps & { open?: boolean }) =>
    open ? React.createElement('div', { role: 'dialog', 'data-testid': 'dialog' }, children) : null,
  DialogContent: ({ children }: MockProps) => React.createElement('div', null, children),
  DialogHeader: ({ children }: MockProps) => React.createElement('div', null, children),
  DialogTitle: ({ children }: MockProps) => React.createElement('h2', null, children),
  DialogDescription: ({ children }: MockProps) => React.createElement('p', null, children),
  DialogFooter: ({ children }: MockProps) => React.createElement('div', null, children),
}));
jest.mock('@/components/ui/tabs', () => ({
  Tabs: ({ children }: MockProps) => React.createElement('div', null, children),
  TabsList: ({ children }: MockProps) => React.createElement('div', null, children),
  TabsTrigger: ({ children }: MockProps) => React.createElement('button', { type: 'button' }, children),
  TabsContent: ({ children }: MockProps) => React.createElement('div', null, children),
}));
jest.mock('@/components/ui/select', () => ({
  Select: ({ children }: MockProps) => React.createElement('div', null, children),
  SelectTrigger: ({ children }: MockProps) => React.createElement(React.Fragment, null, children),
  SelectValue: () => null,
  SelectContent: ({ children }: MockProps) => React.createElement(React.Fragment, null, children),
  SelectItem: ({ children }: MockProps) => React.createElement('div', null, children),
}));
jest.mock('@/components/ui/collapsible', () => ({
  Collapsible: ({ children }: MockProps) => React.createElement('div', null, children),
  CollapsibleTrigger: ({ children }: MockProps) => React.Children.only(children),
  CollapsibleContent: ({ children }: MockProps) => React.createElement('div', null, children),
}));
jest.mock('@/components/PageContainer', () => ({
  PageContainer: ({ children }: MockProps) => React.createElement('div', null, children),
}));
jest.mock('@/components/SearchInput', () => ({ SearchInput: () => null }));
jest.mock('@/utils/navigation', () => ({ navigateExternal: jest.fn() }));
jest.mock('@/contexts/OrganizationContext', () => ({
  useOrganization: () => ({ selectedOrganization: 'Default', currentUser: { organization: 'Default' } }),
}));
jest.mock('../../services/server', () => ({ withIdTokenHeader: undefined }));

// ---- stand-in AppSync -------------------------------------------------------
interface Stored {
  integrationId: string;
  name: string;
  integrationType: string;
  orgId: string;
  status: string;
  config: string;
  createdAt: string;
  updatedAt: string;
}
const state: { items: Stored[]; refuse: Record<string, string> } = { items: [], refuse: {} };

jest.mock('aws-amplify/api', () => ({
  generateClient: () => ({
    graphql: async ({ query }: { query: string }) => {
      const m = /(query|mutation)\s+\w+[^{]*\{\s*(\w+)/.exec(query);
      const operation = m ? m[2] : 'unknown';
      if (state.refuse[operation]) {
        // AppSync rejects with an object that carries an `errors` list; it is not an Error
        throw { data: null, errors: [{ message: state.refuse[operation] }] };
      }
      if (operation === 'listIntegrations') return { data: { listIntegrations: state.items } };
      if (operation === 'updateIntegration') return { data: { updateIntegration: state.items[0] } };
      if (operation === 'testIntegration') return { data: { testIntegration: { success: true, message: 'ok' } } };
      if (operation === 'connectIntegration') return { data: { connectIntegration: state.items[0] } };
      if (operation === 'disconnectIntegration') return { data: { disconnectIntegration: state.items[0] } };
      if (operation === 'deleteIntegration') return { data: { deleteIntegration: { success: true, message: 'ok' } } };
      throw new Error(`unexpected operation ${operation}`);
    },
  }),
}));

import { Integrations } from '../Integrations';

const CUSTOMER_ARN = 'arn:aws:lambda:us-west-2:123456789012:function:orders';
const BROKER_ARN = 'arn:aws:lambda:us-west-2:123456789012:function:citadel-cap-docparse-dev';

const seed = (status: string, lambdaArn = CUSTOMER_ARN) => {
  state.items = [
    {
      integrationId: 'int-1',
      name: 'Orders',
      integrationType: 'AWS_LAMBDA',
      orgId: 'Default',
      status,
      config: JSON.stringify({
        lambdaArn,
        toolSchema: '{"name":"orders"}',
        region: 'us-west-2',
        executionRoleArn: 'arn:aws:iam::123456789012:role/orders',
      }),
      createdAt: '2026-12-15T00:00:00Z',
      updatedAt: '2026-12-15T00:00:00Z',
    },
  ];
};

const renderPage = async () => {
  await act(async () => { render(React.createElement(Integrations)); });
};

beforeEach(() => {
  state.items = [];
  state.refuse = {};
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(window, 'confirm').mockReturnValue(true);
});
afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

describe('Integrations page: a failed list load (CIT-829)', () => {
  it('shows the API message in a banner announced as an alert, not an empty page', async () => {
    state.refuse.listIntegrations = 'Not authorized to list integrations';
    await renderPage();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Not authorized to list integrations');
  });
});

describe('Integrations page: a failed Configure (CIT-829)', () => {
  it('shows the API message inside the open dialog, announced as an alert', async () => {
    seed('CREATED');
    await renderPage();
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: /^Configure$/ }));
    });

    state.refuse.updateIntegration = 'The function does not exist';
    const dialog = await screen.findByTestId('dialog');
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: /Save|Update/i }));
    });

    const alert = await within(await screen.findByTestId('dialog')).findByRole('alert');
    expect(alert).toHaveTextContent('The function does not exist');
  });
});

describe('Integrations page: the API message, not generic text (CIT-829)', () => {
  const cases: Array<{ name: string; status: string; button: RegExp; operation: string; generic: RegExp }> = [
    { name: 'test', status: 'CONFIGURED', button: /Test Connection/i, operation: 'testIntegration', generic: /Connection test failed/i },
    { name: 'connect', status: 'TESTED', button: /^Connect$/, operation: 'connectIntegration', generic: /^Connection failed$/i },
    { name: 'disconnect', status: 'CONNECTED', button: /^Disconnect$/, operation: 'disconnectIntegration', generic: /Disconnect failed/i },
    { name: 'delete', status: 'TESTED', button: /^Delete$/, operation: 'deleteIntegration', generic: /Delete failed/i },
  ];

  it.each(cases)('$name shows the message the API returned', async ({ status, button, operation, generic }) => {
    seed(status);
    await renderPage();
    const trigger = await screen.findByRole('button', { name: button });
    state.refuse[operation] = `Refused by the backend for ${operation}`;
    await act(async () => { fireEvent.click(trigger); });

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(`Refused by the backend for ${operation}`);
    expect(alert).not.toHaveTextContent(generic);
  });
});

describe('Integrations page: a tested broker card (CIT-829)', () => {
  it('keeps Test Connection and Delete and offers no Connect', async () => {
    seed('TESTED', BROKER_ARN);
    await renderPage();

    expect(await screen.findByRole('button', { name: /Test Connection/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Delete$/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Connect$/ })).toBeNull();
  });
});
