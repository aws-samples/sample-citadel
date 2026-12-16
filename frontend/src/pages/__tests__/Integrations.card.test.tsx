/**
 * Integrations page: the card shows the integration's own name and description
 * (CIT-846) and offers Edit in every state, so a tested capability broker can
 * be renamed, described and have its broker settings changed.
 *
 * Real page, real form, real card and real service. Only the Amplify transport
 * is replaced by a stand-in AppSync that validates each document against the
 * backend's schema.graphql (what AppSync does before a resolver runs).
 */
import React from 'react';
import fs from 'fs';
import path from 'path';
import { render, screen, act, waitFor, within, fireEvent, cleanup } from '@testing-library/react';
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
interface Variables { input?: Record<string, unknown>; integrationId?: string }
interface Call { operation: string; query: string; validationErrors: string[]; variables: Variables }
interface Stored {
  integrationId: string;
  name: string;
  description?: string;
  integrationType: string;
  orgId: string;
  status: string;
  config: string;
  createdAt: string;
  updatedAt: string;
}
const calls: Call[] = [];
const store: { items: Stored[]; refuseUpdate: string | null } = { items: [], refuseUpdate: null };

jest.mock('aws-amplify/api', () => ({
  generateClient: () => ({
    graphql: async ({ query, variables }: { query: string; variables: Variables }) => {
      const g = jest.requireActual('graphql');
      const sdlPath = path.resolve(__dirname, '../../../../backend/src/schema/schema.graphql');
      const sdl = fs.readFileSync(sdlPath, 'utf8');
      const scalars = new Set<string>(sdl.match(/\bAWS[A-Za-z]+\b/g) || []);
      const pre = [...scalars]
        .filter((s) => !new RegExp(`scalar ${s}\\b`).test(sdl))
        .map((s) => `scalar ${s}`)
        .join('\n');
      const schema = g.buildASTSchema(g.parse(`${pre}\n${sdl}`), { assumeValidSDL: true });
      const doc = g.parse(query);
      const operation = doc.definitions[0].selectionSet.selections[0].name.value as string;
      const validationErrors: string[] = g
        .validate(schema, doc)
        .map((e: { message: string }) => e.message);
      calls.push({ operation, query, validationErrors, variables });
      if (validationErrors.length) {
        throw { errors: [{ message: `Validation error: ${validationErrors[0]}` }] };
      }
      if (operation === 'listIntegrations') return { data: { listIntegrations: store.items } };
      if (operation === 'updateIntegration') {
        if (store.refuseUpdate) throw { errors: [{ message: store.refuseUpdate }] };
        const input = variables.input as Record<string, unknown>;
        const item = store.items.find((i) => i.integrationId === input.integrationId)!;
        if (typeof input.name === 'string') item.name = input.name;
        if (typeof input.description === 'string') {
          if (input.description) item.description = input.description;
          else delete item.description;
        }
        if (input.config) {
          const sent = typeof input.config === 'string' ? JSON.parse(input.config) : input.config;
          item.config = JSON.stringify({ ...JSON.parse(item.config), ...sent });
        }
        return { data: { updateIntegration: item } };
      }
      if (operation === 'createIntegration') {
        const input = variables.input as Record<string, unknown>;
        return {
          data: {
            createIntegration: {
              integrationId: 'new-1',
              name: input.name,
              integrationType: input.integrationType,
              orgId: input.orgId,
              status: 'CONFIGURED',
              config: '{}',
              createdAt: '2026-12-16T00:00:00Z',
              updatedAt: '2026-12-16T00:00:00Z',
            },
          },
        };
      }
      if (operation === 'testIntegration') {
        return { data: { testIntegration: { success: true, message: 'ok' } } };
      }
      throw new Error(`unexpected operation ${operation}`);
    },
  }),
}));

import { Integrations } from '../Integrations';

const BROKER_ARN = 'arn:aws:lambda:us-west-2:123456789012:function:citadel-cap-docparse-dev';
const CUSTOMER_ARN = 'arn:aws:lambda:us-west-2:123456789012:function:orders';
const OWN_NAME = 'Docs reader (cap-docparse)';
const byId = (id: string) => document.getElementById(id) as HTMLInputElement | null;
const updates = () => calls.filter((c) => c.operation === 'updateIntegration');

const seed = (lambdaArn: string, status: string, extra: Partial<Stored> = {}) => {
  store.items = [
    {
      integrationId: 'int-1',
      name: OWN_NAME,
      integrationType: 'AWS_LAMBDA',
      orgId: 'Default',
      status,
      config: JSON.stringify({ lambdaArn }),
      createdAt: '2026-12-15T00:00:00Z',
      updatedAt: '2026-12-15T00:00:00Z',
      ...extra,
    },
  ];
};

const renderPage = async () => {
  await act(async () => { render(React.createElement(Integrations)); });
  await screen.findByRole('button', { name: /^Delete$/ });
};

beforeEach(() => {
  calls.length = 0;
  store.items = [];
  store.refuseUpdate = null;
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

describe('Integrations page: what the card shows (CIT-846)', () => {
  it('the title is the integration\'s own name and the connector is a secondary label', async () => {
    seed(BROKER_ARN, 'TESTED');
    await renderPage();
    expect(screen.getByRole('heading', { name: /Docs reader \(cap-docparse\)/ })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /AWS Lambda/ })).toBeNull();
    expect(screen.getByText('AWS Lambda')).toBeInTheDocument();
  });

  it('a broker card with no description of its own says what a capability broker does', async () => {
    seed(BROKER_ARN, 'TESTED');
    await renderPage();
    expect(screen.getByText(/capability broker/i)).toBeInTheDocument();
    expect(
      screen.queryByText('Execute custom business logic via Lambda functions as MCP tools'),
    ).toBeNull();
  });

  it('the integration\'s own description replaces the generic text', async () => {
    seed(BROKER_ARN, 'TESTED', { description: 'Reads the PDFs that the claims team uploads' });
    await renderPage();
    expect(screen.getByText('Reads the PDFs that the claims team uploads')).toBeInTheDocument();
  });

  it('a customer function with no description keeps the connector\'s description', async () => {
    seed(CUSTOMER_ARN, 'TESTED');
    await renderPage();
    expect(
      screen.getByText('Execute custom business logic via Lambda functions as MCP tools'),
    ).toBeInTheDocument();
  });

  it('the list query asks for the description and the schema accepts it', async () => {
    seed(BROKER_ARN, 'TESTED');
    await renderPage();
    const list = calls.find((c) => c.operation === 'listIntegrations')!;
    expect(list.validationErrors).toEqual([]);
    expect(list.query).toMatch(/\bdescription\b/);
  });
});

describe('Integrations page: Edit (CIT-846)', () => {
  const openEdit = async () => {
    await renderPage();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Edit$/ })); });
    return screen.findByTestId('dialog');
  };

  it('a tested broker card offers Edit next to Test Connection and Delete', async () => {
    seed(BROKER_ARN, 'TESTED');
    await renderPage();
    expect(screen.getByRole('button', { name: /^Edit$/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Test Connection/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Delete$/ })).toBeInTheDocument();
  });

  it('the form opens with the integration\'s own name, not the connector\'s', async () => {
    seed(BROKER_ARN, 'TESTED', { description: 'Reads PDFs' });
    await openEdit();
    expect(byId('name')!.value).toBe(OWN_NAME);
    expect(byId('description')!.value).toBe('Reads PDFs');
    expect(byId('lambdaArn')!.value).toBe(BROKER_ARN);
  });

  it('a new name and description send only name, description and config, and the card shows them', async () => {
    seed(BROKER_ARN, 'TESTED');
    await openEdit();
    fireEvent.change(byId('name')!, { target: { value: 'Claims PDF reader' } });
    fireEvent.change(byId('description')!, { target: { value: 'Reads claim PDFs' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Update Integration/i }));
    });

    await waitFor(() => expect(updates()).toHaveLength(1));
    const sent = updates()[0];
    expect(sent.validationErrors).toEqual([]);
    expect(Object.keys(sent.variables.input!).sort()).toEqual(
      ['config', 'description', 'integrationId', 'name'],
    );
    expect(sent.variables.input).toMatchObject({
      integrationId: 'int-1',
      name: 'Claims PDF reader',
      description: 'Reads claim PDFs',
    });
    expect(sent.variables.input!.config).toEqual({ lambdaArn: BROKER_ARN });
    await screen.findByRole('heading', { name: /Claims PDF reader/ });
    expect(screen.getByText('Reads claim PDFs')).toBeInTheDocument();
  });

  it('an unchanged name and description are not sent again', async () => {
    seed(BROKER_ARN, 'TESTED', { description: 'Reads PDFs' });
    await openEdit();
    fireEvent.change(byId('brokerSettings')!, { target: { value: '{"allowedRecipientDomains":["a.org"]}' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Update Integration/i }));
    });
    await waitFor(() => expect(updates()).toHaveLength(1));
    const input = updates()[0].variables.input!;
    expect(input).not.toHaveProperty('name');
    expect(input).not.toHaveProperty('description');
    expect(input.config).toEqual({
      lambdaArn: BROKER_ARN,
      allowedRecipientDomains: ['a.org'],
    });
  });

  it('clearing the description sends an empty string, which removes it', async () => {
    seed(BROKER_ARN, 'TESTED', { description: 'Reads PDFs' });
    await openEdit();
    fireEvent.change(byId('description')!, { target: { value: '' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Update Integration/i }));
    });
    await waitFor(() => expect(updates()).toHaveLength(1));
    expect(updates()[0].variables.input).toMatchObject({ description: '' });
  });

  it('a description over 500 characters is refused next to the field and sends nothing', async () => {
    seed(BROKER_ARN, 'TESTED');
    await openEdit();
    fireEvent.change(byId('description')!, { target: { value: 'x'.repeat(501) } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Update Integration/i }));
    });
    expect(within(screen.getByTestId('dialog')).getByRole('alert')).toHaveTextContent(/500/);
    expect(updates()).toHaveLength(0);
  });

  it('a refused update is shown inside the open dialog', async () => {
    store.refuseUpdate = 'UnauthorizedError: registry:update permission required to update integration';
    seed(BROKER_ARN, 'TESTED');
    await openEdit();
    fireEvent.change(byId('name')!, { target: { value: 'Other' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Update Integration/i }));
    });
    const alert = await within(screen.getByTestId('dialog')).findByRole('alert');
    expect(alert).toHaveTextContent(/UnauthorizedError/);
  });
});

describe('Integrations page: Add dialog sends the description (CIT-846)', () => {
  const createCalls = () => calls.filter((c) => c.operation === 'createIntegration');

  const fillAddDialog = async (description: string) => {
    seed(CUSTOMER_ARN, 'TESTED');
    await renderPage();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Add Connectors/i }));
    });
    const dlg = await screen.findByTestId('dialog');
    const option = (await within(dlg).findAllByText(/AWS Lambda/))[0];
    await act(async () => {
      fireEvent.click(option);
    });
    await waitFor(() => expect(byId('name')).not.toBeNull());
    await act(async () => {
      fireEvent.change(byId('name')!, { target: { value: 'Docs reader 2' } });
      if (description) fireEvent.change(byId('description')!, { target: { value: description } });
      fireEvent.change(byId('lambdaArn')!, { target: { value: BROKER_ARN } });
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Create Integration/i }));
    });
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    return createCalls()[0];
  };

  it('a description typed in the Add dialog reaches createIntegration, trimmed', async () => {
    const call = await fillAddDialog('  Reads PDFs for my team  ');
    expect(call.variables.input).toHaveProperty('description', 'Reads PDFs for my team');
    expect(call.validationErrors).toEqual([]);
  });

  it('no description key is sent when none was typed', async () => {
    const call = await fillAddDialog('');
    expect(call.variables.input).not.toHaveProperty('description');
  });
});
