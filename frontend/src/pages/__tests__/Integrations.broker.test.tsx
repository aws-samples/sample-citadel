/**
 * Integrations page, capability broker flow (CIT-828, CIT-825).
 *
 * Real page, real form, real card and real service. Only the Amplify transport
 * is replaced by a stand-in AppSync: it validates each document against the
 * backend's schema.graphql before it calls anything (what AppSync does before
 * a resolver runs) and keeps the integrations in memory.
 *
 * The owner's steps: open "Add Connectors", pick AWS Lambda, type a name and a
 * broker ARN, click "Create Integration".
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
interface CreateInput { name: string; integrationType: string; orgId: string; config: string }
interface Variables { input: CreateInput; integrationId: string }
interface Call { operation: string; validationErrors: string[]; variables: Variables }
interface StoredIntegration extends CreateInput {
  integrationId: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}
const calls: Call[] = [];
const store: { items: StoredIntegration[]; refuseCreate: string | null } = { items: [], refuseCreate: null };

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
      calls.push({ operation, validationErrors, variables });

      if (validationErrors.length) {
        // AppSync answers a rejected document with an error list, before any resolver
        throw { errors: [{ message: `Validation error of type FieldUndefined: ${validationErrors[0]}` }] };
      }
      if (operation === 'listIntegrations') return { data: { listIntegrations: store.items } };
      if (operation === 'createIntegration') {
        if (store.refuseCreate) throw { errors: [{ message: store.refuseCreate }] };
        const input = variables.input;
        const item: StoredIntegration = {
          integrationId: 'int-1',
          name: input.name,
          integrationType: input.integrationType,
          orgId: input.orgId,
          status: 'CONFIGURED',
          config: input.config,
          createdAt: '2026-12-15T00:00:00Z',
          updatedAt: '2026-12-15T00:00:00Z',
        };
        store.items.push(item);
        return { data: { createIntegration: item } };
      }
      if (operation === 'testIntegration') {
        store.items.forEach((i) => { if (i.integrationId === variables.integrationId) i.status = 'TESTED'; });
        return { data: { testIntegration: { success: true, message: 'ok' } } };
      }
      throw new Error(`unexpected operation ${operation}`);
    },
  }),
}));

import { Integrations } from '../Integrations';

const BROKER_ARN = 'arn:aws:lambda:us-west-2:123456789012:function:citadel-cap-docparse-dev';
const CUSTOMER_ARN = 'arn:aws:lambda:us-west-2:123456789012:function:orders';
const byId = (id: string) => document.getElementById(id) as HTMLInputElement | null;

const seed = (lambdaArn: string, status: string) => {
  store.items = [
    {
      integrationId: 'int-1',
      name: 'Docs reader',
      integrationType: 'AWS_LAMBDA',
      orgId: 'Default',
      status,
      config: JSON.stringify({ lambdaArn }),
      createdAt: '2026-12-15T00:00:00Z',
      updatedAt: '2026-12-15T00:00:00Z',
    },
  ];
};

async function openLambdaForm() {
  await act(async () => { render(React.createElement(Integrations)); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Add Connectors/i })); });
  await act(async () => { fireEvent.click(await screen.findByText('AWS Lambda')); });
}

async function typeBrokerAndCreate() {
  fireEvent.change(byId('name')!, { target: { value: 'Docs reader (cap-docparse)' } });
  fireEvent.change(byId('lambdaArn')!, { target: { value: BROKER_ARN } });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /Create Integration/i }));
  });
}

beforeEach(() => {
  calls.length = 0;
  store.items = [];
  store.refuseCreate = null;
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

describe('Integrations page: Create Integration for a capability broker (CIT-828)', () => {
  it('the owner steps send a createIntegration that the schema accepts and the integration is created', async () => {
    await openLambdaForm();
    await typeBrokerAndCreate();

    await waitFor(() => expect(calls.some((c) => c.operation === 'createIntegration')).toBe(true));
    const create = calls.find((c) => c.operation === 'createIntegration')!;
    expect(create.validationErrors).toEqual([]);
    expect(create.variables.input.integrationType).toBe('AWS_LAMBDA');
    expect(JSON.parse(create.variables.input.config)).toEqual({ lambdaArn: BROKER_ARN });
    expect(store.items).toHaveLength(1);

    await waitFor(() => expect(screen.queryByTestId('dialog')).toBeNull());
    expect(screen.getByRole('status')).toHaveTextContent(/created successfully/i);
  });

  it('a refused create is shown inside the open dialog and announced as an alert', async () => {
    store.refuseCreate = 'The function is not a registered capability broker';
    await openLambdaForm();
    await typeBrokerAndCreate();

    const dialog = await screen.findByTestId('dialog');
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('The function is not a registered capability broker');
    expect(store.items).toHaveLength(0);
  });

  it('a create with a missing name is refused next to the field and sends nothing', async () => {
    await openLambdaForm();
    fireEvent.change(byId('lambdaArn')!, { target: { value: BROKER_ARN } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Create Integration/i }));
    });

    const dialog = screen.getByTestId('dialog');
    expect(within(dialog).getByRole('alert')).toHaveTextContent(/name/i);
    expect(calls.some((c) => c.operation === 'createIntegration')).toBe(false);
  });
});

describe('Integrations page: a capability broker card (CIT-825)', () => {
  const connectButton = () => screen.queryByRole('button', { name: /^Connect$/ });

  it('after Test Connection the banner says no Connect step is needed and the card has no Connect button', async () => {
    seed(BROKER_ARN, 'CONFIGURED');
    await act(async () => { render(React.createElement(Integrations)); });
    const testButton = await screen.findByRole('button', { name: /Test Connection/i });
    await act(async () => { fireEvent.click(testButton); });

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/Connection test successful/i));
    const banner = screen.getByRole('status');
    expect(banner).not.toHaveTextContent(/you can now connect/i);
    expect(banner).toHaveTextContent(/no Connect step/i);

    await waitFor(() => expect(store.items[0].status).toBe('TESTED'));
    expect(connectButton()).toBeNull();
  });

  it('a tested broker card offers no Connect button', async () => {
    seed(BROKER_ARN, 'TESTED');
    await act(async () => { render(React.createElement(Integrations)); });
    await screen.findByText(/AWS Lambda/);
    expect(connectButton()).toBeNull();
  });

  it('a customer function keeps the old banner and its Connect button', async () => {
    seed(CUSTOMER_ARN, 'CONFIGURED');
    await act(async () => { render(React.createElement(Integrations)); });
    const testButton = await screen.findByRole('button', { name: /Test Connection/i });
    await act(async () => { fireEvent.click(testButton); });

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/you can now connect/i));
    await waitFor(() => expect(connectButton()).not.toBeNull());
  });
});
