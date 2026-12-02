/**
 * OrgEnforcementModeControl — shows an organisation's enforcement override and
 * the effective mode, and lets an admin set a stricter mode after confirming.
 */
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import type { ButtonHTMLAttributes, HTMLAttributes, LabelHTMLAttributes, ReactNode } from 'react';

jest.mock('@/components/ui/button', () => ({
  Button: ({ children, onClick, disabled, ...rest }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button onClick={onClick} disabled={disabled} {...rest}>
      {children}
    </button>
  ),
}));
jest.mock('@/components/ui/label', () => ({
  Label: ({ children, ...props }: LabelHTMLAttributes<HTMLLabelElement>) => (
    <label {...props}>{children}</label>
  ),
}));
jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children, className, ...rest }: HTMLAttributes<HTMLSpanElement>) => (
    <span className={className} {...rest}>
      {children}
    </span>
  ),
}));
// A native <select> stands in for the Radix select, which needs pointer events.
jest.mock('@/components/ui/select', () => ({
  Select: ({
    children,
    value,
    onValueChange,
    disabled,
  }: {
    children?: ReactNode;
    value?: string;
    onValueChange: (value: string) => void;
    disabled?: boolean;
  }) => (
    <select
      data-testid="org-mode-select"
      value={value}
      disabled={disabled}
      onChange={(e) => onValueChange(e.target.value)}
    >
      <option value="" />
      {children}
    </select>
  ),
  SelectContent: ({ children }: { children?: ReactNode }) => <>{children}</>,
  SelectItem: ({ children, value }: { children?: ReactNode; value: string }) => (
    <option value={value}>{children}</option>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
}));
jest.mock('@/components/ui/alert-dialog', () => ({
  AlertDialog: ({ children, open }: { children?: ReactNode; open?: boolean }) =>
    open ? <div data-testid="alert-dialog">{children}</div> : null,
  AlertDialogContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  AlertDialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  AlertDialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  AlertDialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  AlertDialogDescription: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  AlertDialogAction: ({ children, onClick, disabled }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
  AlertDialogCancel: ({ children, onClick, disabled }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
}));

const mockSetMode = jest.fn();
jest.mock('@/services/userManagementService', () => ({
  userManagementService: {
    setOrganizationEnforcementMode: (...args: unknown[]) => mockSetMode(...args),
  },
}));

import { OrgEnforcementModeControl } from '../OrgEnforcementModeControl';

type Org = Parameters<typeof OrgEnforcementModeControl>[0]['org'];

const baseOrg: Org = {
  orgId: 'org-1',
  name: 'Acme',
  enforcementMode: null,
  enforcementEffectiveAt: null,
};

function renderControl(overrides: Partial<Parameters<typeof OrgEnforcementModeControl>[0]> = {}) {
  const onChanged = jest.fn();
  const utils = render(
    <OrgEnforcementModeControl
      org={baseOrg}
      isAdmin={true}
      deploymentMode="permissive"
      onChanged={onChanged}
      {...overrides}
    />,
  );
  return { onChanged, ...utils };
}

function choose(mode: string) {
  fireEvent.change(screen.getByTestId('org-mode-select'), { target: { value: mode } });
}

function optionValues(): string[] {
  return Array.from(screen.getByTestId('org-mode-select').querySelectorAll('option'))
    .map((o) => (o as HTMLOptionElement).value)
    .filter(Boolean);
}

describe('OrgEnforcementModeControl', () => {
  beforeEach(() => jest.clearAllMocks());

  describe('visibility', () => {
    it('renders nothing for a non-admin', () => {
      renderControl({ isAdmin: false });

      expect(screen.queryByTestId('org-enforcement-mode-control')).not.toBeInTheDocument();
    });

    it('renders for an admin', () => {
      renderControl();

      expect(screen.getByTestId('org-enforcement-mode-control')).toBeInTheDocument();
    });
  });

  describe('current and effective mode', () => {
    it('shows the deployment mode, "No override" and the effective mode', () => {
      renderControl({ deploymentMode: 'shadow' });

      expect(screen.getByTestId('org-mode-deployment')).toHaveTextContent('shadow');
      expect(screen.getByTestId('org-mode-override')).toHaveTextContent('No override');
      expect(screen.getByTestId('org-mode-effective')).toHaveTextContent('shadow');
    });

    it('shows the stricter org override as the effective mode', () => {
      renderControl({
        deploymentMode: 'permissive',
        org: {
          ...baseOrg,
          enforcementMode: 'strict',
          enforcementEffectiveAt: '2026-06-01T00:00:00Z',
        },
      });

      expect(screen.getByTestId('org-mode-override')).toHaveTextContent('strict');
      expect(screen.getByTestId('org-mode-effective')).toHaveTextContent('strict');
    });

    it('shows the deployment mode as effective when the override is looser, and says the override has no effect', () => {
      renderControl({
        deploymentMode: 'shadow',
        org: { ...baseOrg, enforcementMode: 'permissive' },
      });

      expect(screen.getByTestId('org-mode-effective')).toHaveTextContent('shadow');
      expect(screen.getByTestId('org-mode-override-note')).toHaveTextContent(
        'No effect while the deployment mode is shadow.',
      );
    });

    it('does not show the no-effect note when the override tightens the mode', () => {
      renderControl({
        deploymentMode: 'permissive',
        org: { ...baseOrg, enforcementMode: 'shadow' },
      });

      expect(screen.queryByTestId('org-mode-override-note')).not.toBeInTheDocument();
    });

    it('shows no cutoff text when none is set', () => {
      renderControl();

      expect(screen.queryByTestId('org-mode-cutoff')).not.toBeInTheDocument();
    });

    it('explains that the cutoff is set once and never moves', () => {
      renderControl({
        org: {
          ...baseOrg,
          enforcementMode: 'shadow',
          enforcementEffectiveAt: '2026-06-01T00:00:00Z',
        },
      });

      const cutoff = screen.getByTestId('org-mode-cutoff');
      expect(cutoff).toHaveTextContent('Grandfathering cutoff');
      expect(cutoff).toHaveTextContent('never moves');
    });
  });

  describe('offered modes', () => {
    it('offers shadow and strict above a permissive effective mode', () => {
      renderControl({ deploymentMode: 'permissive' });

      expect(optionValues()).toEqual(['shadow', 'strict']);
    });

    it('offers only strict above shadow', () => {
      renderControl({ deploymentMode: 'shadow' });

      expect(optionValues()).toEqual(['strict']);
    });

    it('offers only strict when the org is already at shadow over a permissive deployment', () => {
      renderControl({
        deploymentMode: 'permissive',
        org: { ...baseOrg, enforcementMode: 'shadow' },
      });

      expect(optionValues()).toEqual(['strict']);
    });

    it('never offers a mode at or below the effective mode', () => {
      renderControl({ deploymentMode: 'shadow' });

      expect(optionValues()).not.toContain('permissive');
      expect(optionValues()).not.toContain('shadow');
    });

    it('names the group and the Set Mode button after the organisation', () => {
      renderControl();

      expect(screen.getByRole('group', { name: 'Enforcement Mode' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Set Mode for Acme' })).toBeInTheDocument();
    });

    it('keeps Set Mode disabled until a mode is chosen', () => {
      renderControl();

      expect(screen.getByRole('button', { name: /^Set Mode/ })).toBeDisabled();
      choose('shadow');
      expect(screen.getByRole('button', { name: /^Set Mode/ })).toBeEnabled();
    });
  });

  describe('when the mode cannot be tightened', () => {
    it('disables the controls when the deployment mode is strict', () => {
      renderControl({ deploymentMode: 'strict' });

      expect(screen.getByTestId('org-mode-select')).toBeDisabled();
      expect(screen.getByRole('button', { name: /^Set Mode/ })).toBeDisabled();
      expect(screen.getByTestId('org-mode-at-max')).toHaveTextContent(
        'The deployment mode is strict, so an organisation override cannot tighten it.',
      );
    });

    it('disables the controls when the org is already strict', () => {
      renderControl({
        deploymentMode: 'shadow',
        org: {
          ...baseOrg,
          enforcementMode: 'strict',
          enforcementEffectiveAt: '2026-06-01T00:00:00Z',
        },
      });

      expect(screen.getByTestId('org-mode-select')).toBeDisabled();
      expect(screen.getByRole('button', { name: /^Set Mode/ })).toBeDisabled();
      expect(screen.getByTestId('org-mode-at-max')).toHaveTextContent(
        'Already strict. There is nothing stricter to set.',
      );
    });

    it('does not open the confirm dialog from a disabled control', () => {
      renderControl({ deploymentMode: 'strict' });

      fireEvent.click(screen.getByRole('button', { name: /^Set Mode/ }));

      expect(screen.queryByTestId('alert-dialog')).not.toBeInTheDocument();
    });
  });

  describe('when the deployment mode is unavailable', () => {
    it.each([null, undefined, 'unknown', ''])(
      'shows an empty state for %p and disables the controls',
      (mode) => {
        renderControl({ deploymentMode: mode });

        expect(screen.getByTestId('org-mode-unavailable')).toHaveTextContent(
          'Deployment mode unavailable.',
        );
        expect(screen.getByTestId('org-mode-effective')).toHaveTextContent('Unknown');
        expect(screen.getByTestId('org-mode-select')).toBeDisabled();
        expect(screen.getByRole('button', { name: /^Set Mode/ })).toBeDisabled();
      },
    );
  });

  describe('confirm dialog', () => {
    it('opens a confirm dialog naming the org and the target mode, without calling the service', () => {
      renderControl();

      choose('strict');
      fireEvent.click(screen.getByRole('button', { name: /^Set Mode/ }));

      const dialog = screen.getByTestId('alert-dialog');
      expect(dialog).toHaveTextContent('Set Acme to strict?');
      expect(mockSetMode).not.toHaveBeenCalled();
    });

    it('warns that the first shadow or strict stamps a permanent cutoff', () => {
      renderControl();

      choose('shadow');
      fireEvent.click(screen.getByRole('button', { name: /^Set Mode/ }));

      const dialog = screen.getByTestId('alert-dialog');
      expect(dialog).toHaveTextContent('grandfathering cutoff');
      expect(dialog).toHaveTextContent('never moves');
    });

    it('says the existing cutoff stays when one is already set', () => {
      renderControl({
        deploymentMode: 'permissive',
        org: {
          ...baseOrg,
          enforcementMode: 'shadow',
          enforcementEffectiveAt: '2026-06-01T00:00:00Z',
        },
      });

      choose('strict');
      fireEvent.click(screen.getByRole('button', { name: /^Set Mode/ }));

      expect(screen.getByTestId('alert-dialog')).toHaveTextContent(
        'existing grandfathering cutoff',
      );
    });

    it('describes what strict does to dispatches', () => {
      renderControl();

      choose('strict');
      fireEvent.click(screen.getByRole('button', { name: /^Set Mode/ }));

      expect(screen.getByTestId('alert-dialog')).toHaveTextContent(
        'Strict blocks dispatches in this organisation that fail the governance gate.',
      );
    });

    it('cancelling closes the dialog and does not call the service', () => {
      renderControl();

      choose('strict');
      fireEvent.click(screen.getByRole('button', { name: /^Set Mode/ }));
      fireEvent.click(
        within(screen.getByTestId('alert-dialog')).getByRole('button', { name: 'Cancel' }),
      );

      expect(screen.queryByTestId('alert-dialog')).not.toBeInTheDocument();
      expect(mockSetMode).not.toHaveBeenCalled();
    });
  });

  describe('setting the mode', () => {
    const updated = {
      orgId: 'org-1',
      name: 'Acme',
      enforcementMode: 'strict',
      enforcementEffectiveAt: '2026-12-01T00:00:00Z',
    };

    it('confirming calls the service with the org id and the chosen mode', async () => {
      mockSetMode.mockResolvedValue(updated);
      renderControl();

      choose('strict');
      fireEvent.click(screen.getByRole('button', { name: /^Set Mode/ }));
      fireEvent.click(
        within(screen.getByTestId('alert-dialog')).getByRole('button', { name: 'Set to strict' }),
      );

      await waitFor(() => expect(mockSetMode).toHaveBeenCalledWith('org-1', 'strict'));
      expect(mockSetMode).toHaveBeenCalledTimes(1);
    });

    it('on success closes the dialog, clears the selection and reports the updated org', async () => {
      mockSetMode.mockResolvedValue(updated);
      const { onChanged } = renderControl();

      choose('strict');
      fireEvent.click(screen.getByRole('button', { name: /^Set Mode/ }));
      fireEvent.click(
        within(screen.getByTestId('alert-dialog')).getByRole('button', { name: 'Set to strict' }),
      );

      await waitFor(() => expect(onChanged).toHaveBeenCalledWith(updated));
      expect(screen.queryByTestId('alert-dialog')).not.toBeInTheDocument();
      expect((screen.getByTestId('org-mode-select') as HTMLSelectElement).value).toBe('');
    });

    it('disables the buttons while the request is in flight', async () => {
      let resolve!: (v: unknown) => void;
      mockSetMode.mockReturnValue(
        new Promise((r) => {
          resolve = r;
        }),
      );
      renderControl();

      choose('strict');
      fireEvent.click(screen.getByRole('button', { name: /^Set Mode/ }));
      fireEvent.click(
        within(screen.getByTestId('alert-dialog')).getByRole('button', { name: 'Set to strict' }),
      );

      const dialog = screen.getByTestId('alert-dialog');
      await waitFor(() =>
        expect(within(dialog).getByRole('button', { name: 'Setting…' })).toBeDisabled(),
      );
      expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled();

      resolve(updated);
      await waitFor(() => expect(screen.queryByTestId('alert-dialog')).not.toBeInTheDocument());
    });

    it('on failure keeps the dialog open, shows the server message and does not report a change', async () => {
      mockSetMode.mockRejectedValue(new Error('Admin access required'));
      const { onChanged } = renderControl();

      choose('strict');
      fireEvent.click(screen.getByRole('button', { name: /^Set Mode/ }));
      fireEvent.click(
        within(screen.getByTestId('alert-dialog')).getByRole('button', { name: 'Set to strict' }),
      );

      const error = await screen.findByTestId('org-mode-error');
      expect(error).toHaveTextContent('Admin access required');
      expect(screen.getByTestId('alert-dialog')).toBeInTheDocument();
      expect(onChanged).not.toHaveBeenCalled();
    });

    it('falls back to a generic message when the error has none', async () => {
      mockSetMode.mockRejectedValue({});
      renderControl();

      choose('shadow');
      fireEvent.click(screen.getByRole('button', { name: /^Set Mode/ }));
      fireEvent.click(
        within(screen.getByTestId('alert-dialog')).getByRole('button', { name: 'Set to shadow' }),
      );

      expect(await screen.findByTestId('org-mode-error')).toHaveTextContent(
        'Failed to set enforcement mode',
      );
    });

    it('lets the admin retry after a failure', async () => {
      mockSetMode.mockRejectedValueOnce(new Error('Network error')).mockResolvedValueOnce(updated);
      const { onChanged } = renderControl();

      choose('strict');
      fireEvent.click(screen.getByRole('button', { name: /^Set Mode/ }));
      fireEvent.click(
        within(screen.getByTestId('alert-dialog')).getByRole('button', { name: 'Set to strict' }),
      );
      await screen.findByTestId('org-mode-error');

      fireEvent.click(
        within(screen.getByTestId('alert-dialog')).getByRole('button', { name: 'Set to strict' }),
      );

      await waitFor(() => expect(onChanged).toHaveBeenCalledWith(updated));
      expect(screen.queryByTestId('org-mode-error')).not.toBeInTheDocument();
    });

    it('clears a stale error when the dialog is cancelled and reopened', async () => {
      mockSetMode.mockRejectedValue(new Error('Network error'));
      renderControl();

      choose('strict');
      fireEvent.click(screen.getByRole('button', { name: /^Set Mode/ }));
      fireEvent.click(
        within(screen.getByTestId('alert-dialog')).getByRole('button', { name: 'Set to strict' }),
      );
      await screen.findByTestId('org-mode-error');
      fireEvent.click(
        within(screen.getByTestId('alert-dialog')).getByRole('button', { name: 'Cancel' }),
      );
      fireEvent.click(screen.getByRole('button', { name: /^Set Mode/ }));

      expect(screen.queryByTestId('org-mode-error')).not.toBeInTheDocument();
    });
  });
});
