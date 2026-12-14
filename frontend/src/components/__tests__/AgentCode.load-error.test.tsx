/**
 * AgentCodeTab error states (CIT-809): a failed code load and a failed
 * editor start each say what failed and what the user can do, and neither
 * leaves an editable placeholder or replaces the whole page.
 */
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';

let mockEditorMode: 'ok' | 'throw' = 'ok';

jest.mock('../MonacoEditor', () => ({
  MonacoEditor: () => {
    if (mockEditorMode === 'throw') {
      throw new Error('Cannot set configuration for unknown language python');
    }
    return React.createElement('div', { 'data-testid': 'editor' });
  },
}));

import { AgentCodeTab } from '../AgentCode';

function renderTab(extra: Record<string, unknown> = {}) {
  return render(
    <AgentCodeTab
      isCreating={false}
      isEditing={false}
      agentCode="print('stored code')"
      onCodeChange={jest.fn()}
      onStartEdit={jest.fn()}
      onSave={jest.fn()}
      onCancel={jest.fn()}
      {...extra}
    />,
  );
}

describe('AgentCodeTab error states (CIT-809)', () => {
  let consoleError: jest.SpyInstance;
  beforeEach(() => {
    mockEditorMode = 'ok';
    consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => consoleError.mockRestore());

  it('names the failed load, offers a retry, and hides the editor and Edit', async () => {
    const onRetry = jest.fn();
    renderTab({ loadError: 'ValidationException: bad id', onRetry });

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('could not be loaded');
    expect(alert).toHaveTextContent('ValidationException: bad id');
    expect(alert).toHaveTextContent(/contact an administrator/i);
    expect(screen.queryByTestId('editor')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('keeps the page and shows the cause when the editor throws on mount', async () => {
    mockEditorMode = 'throw';
    renderTab();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('editor could not start');
    expect(alert).toHaveTextContent('unknown language python');
    expect(alert).toHaveTextContent(/reload the page/i);
    // The stored code stays readable, and the tab chrome is still there.
    expect(screen.getByText("print('stored code')")).toBeInTheDocument();
    expect(screen.getByText('Agent Code')).toBeInTheDocument();
    expect(screen.queryByText('Something went wrong')).not.toBeInTheDocument();
  });

  it('shows the editor and no alert when nothing failed', () => {
    renderTab();

    expect(screen.getByTestId('editor')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
