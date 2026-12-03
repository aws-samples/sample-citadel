/**
 * AppBuilderWizard submit: an app manifest conflict (APP_MANIFEST_CONFLICT,
 * AppManifestConflictError) must never lead to a second app.
 *
 * Submit is a chain: create the app, then add its parts. A conflict on a part
 * wrote nothing, so repeating that part is safe, but running the chain again
 * from the top would call createApp a second time. The wizard remembers the
 * created app and the parts already saved, and Retry resumes at the failed
 * part. After the create has succeeded the wizard also stops offering Back
 * and the step links, so the remembered parts always match what is on screen.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import type { ComponentProps } from 'react';

jest.mock('@/components/ui/button', () => ({
  Button: ({ children, onClick, disabled }: ComponentProps<'button'>) => (
    <button onClick={onClick} disabled={disabled}>{children}</button>
  ),
}));
jest.mock('@/components/ui/card', () => ({
  Card: ({ children }: ComponentProps<'div'>) => <div>{children}</div>,
}));
jest.mock('@/components/ui/input', () => ({
  Input: (props: ComponentProps<'input'>) => <input {...props} />,
}));
jest.mock('@/components/ui/label', () => ({
  Label: ({ children, ...props }: ComponentProps<'label'>) => <label {...props}>{children}</label>,
}));
jest.mock('@/components/ui/textarea', () => ({
  Textarea: (props: ComponentProps<'textarea'>) => <textarea {...props} />,
}));
jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: ComponentProps<'span'>) => <span>{children}</span>,
}));
jest.mock('@/components/ui/utils', () => ({
  cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
}));
jest.mock('@/components/ModelOverrideSelect', () => ({
  ModelOverrideSelect: () => null,
}));
jest.mock('@/contexts/OrganizationContext', () => ({
  useOrganization: () => ({ selectedOrganization: 'test-org' }),
}));
jest.mock('@/services/appApiService', () => ({
  appApiService: {
    createApp: jest.fn(),
    addAppComponent: jest.fn(),
    bindWorkflowToApp: jest.fn(),
    setAppConfigSchema: jest.fn(),
    setAppConfigValues: jest.fn(),
  },
}));
jest.mock('@/services/agentConfigService', () => ({
  agentConfigService: { listAgentConfigs: jest.fn().mockResolvedValue([]) },
}));
jest.mock('@/services/workflowApiService', () => ({
  workflowApiService: { listWorkflows: jest.fn().mockResolvedValue({ items: [] }) },
}));
jest.mock('@/utils/wizardValidation', () => ({
  validateAppName: () => ({ valid: true, errors: [] }),
  validateWizardStep: () => ({ valid: true, error: null }),
}));
jest.mock('@/utils/promptLimits', () => ({
  MAX_SYSTEM_PROMPT_ADDITION_CHARS: 2000,
}));

import { appApiService } from '../../services/appApiService';
import { AppBuilderWizard } from '../AppBuilderWizard';

const api = appApiService as unknown as Record<string, jest.Mock>;

/** What the backend reports: the message prefix is what reaches the views. */
const conflict = () =>
  new Error(
    'app_manifest_conflict: app app-new-1 was modified concurrently (7 attempts). Please retry.',
  );

const onComplete = jest.fn();

async function openReview() {
  render(
    <AppBuilderWizard
      onComplete={onComplete}
      prefill={{
        name: 'My App',
        description: '',
        agentIds: ['agent-1', 'agent-2'],
        integrationIds: [],
      }}
    />,
  );
  for (let i = 0; i < 5; i++) {
    fireEvent.click(screen.getByRole('button', { name: /next/i }));
  }
  await screen.findByRole('button', { name: 'Create App' });
}

const agentCalls = (): string[] =>
  api.addAppComponent.mock.calls.map((c) => JSON.parse(c[1].data).agentId);

beforeEach(() => {
  jest.clearAllMocks();
  api.createApp.mockResolvedValue({ appId: 'app-new-1', version: 1 });
  api.addAppComponent.mockResolvedValue({});
});

describe('AppBuilderWizard submit: manifest conflict', () => {
  it('creates the app and its parts once when nothing conflicts', async () => {
    await openReview();

    fireEvent.click(screen.getByRole('button', { name: 'Create App' }));

    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(api.createApp).toHaveBeenCalledTimes(1);
    expect(agentCalls()).toEqual(['agent-1', 'agent-2']);
  });

  it('shows a conflict message and a Retry action when a part conflicts', async () => {
    api.addAppComponent
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(conflict());
    await openReview();

    fireEvent.click(screen.getByRole('button', { name: 'Create App' }));

    expect(
      await screen.findByText(/someone else was changing this app/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/"My App" was created/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('Retry resumes at the failed part and never calls createApp again', async () => {
    api.addAppComponent
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(conflict())
      .mockResolvedValue({});
    await openReview();
    fireEvent.click(screen.getByRole('button', { name: 'Create App' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(api.createApp).toHaveBeenCalledTimes(1);
    // agent-1 saved once; agent-2 failed once and was saved on the retry.
    expect(agentCalls()).toEqual(['agent-1', 'agent-2', 'agent-2']);
  });

  it('keeps offering Retry while the part keeps conflicting, still with one app', async () => {
    api.addAppComponent
      .mockRejectedValueOnce(conflict())
      .mockRejectedValueOnce(conflict())
      .mockResolvedValue({});
    await openReview();
    fireEvent.click(screen.getByRole('button', { name: 'Create App' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(api.addAppComponent).toHaveBeenCalledTimes(2));
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(api.createApp).toHaveBeenCalledTimes(1);
    expect(agentCalls()).toEqual(['agent-1', 'agent-1', 'agent-1', 'agent-2']);
  });

  it('recognises the conflict from the error name and code as well as the message', async () => {
    const byCode = Object.assign(new Error('Lambda error'), {
      code: 'APP_MANIFEST_CONFLICT',
    });
    api.addAppComponent.mockRejectedValueOnce(byCode).mockResolvedValue({});
    await openReview();

    fireEvent.click(screen.getByRole('button', { name: 'Create App' }));

    expect(
      await screen.findByText(/someone else was changing this app/i),
    ).toBeInTheDocument();
  });

  it('retries a conflict on createApp itself, which wrote nothing, with a message that says so', async () => {
    api.createApp.mockRejectedValueOnce(conflict());
    await openReview();

    fireEvent.click(screen.getByRole('button', { name: 'Create App' }));

    expect(await screen.findByText(/nothing was saved/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(api.createApp).toHaveBeenCalledTimes(2);
    expect(agentCalls()).toEqual(['agent-1', 'agent-2']);
  });

  it('after the create succeeded, a failure that is not a conflict also resumes without a second app', async () => {
    api.addAppComponent
      .mockRejectedValueOnce(new Error('Agent not found in registry or legacy catalog'))
      .mockResolvedValue({});
    await openReview();
    fireEvent.click(screen.getByRole('button', { name: 'Create App' }));

    expect(
      await screen.findByText(/Agent not found in registry or legacy catalog/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(api.createApp).toHaveBeenCalledTimes(1);
  });

  it('offers Leave instead of Back once the app exists, and Leave closes the wizard', async () => {
    api.addAppComponent.mockRejectedValueOnce(conflict());
    await openReview();
    fireEvent.click(screen.getByRole('button', { name: 'Create App' }));
    await screen.findByRole('button', { name: 'Retry' });

    expect(screen.queryByRole('button', { name: /back/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(api.createApp).toHaveBeenCalledTimes(1);
  });

  it('does not disable Back when the create itself failed (no app exists)', async () => {
    api.createApp.mockRejectedValueOnce(conflict());
    await openReview();
    fireEvent.click(screen.getByRole('button', { name: 'Create App' }));
    await screen.findByRole('button', { name: 'Retry' });

    expect(screen.getByRole('button', { name: /back/i })).toBeInTheDocument();
  });
});
