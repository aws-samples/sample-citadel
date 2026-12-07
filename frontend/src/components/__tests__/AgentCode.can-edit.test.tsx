/**
 * AgentCodeTab — the Edit button follows the canEdit prop (CIT-660).
 * The prop defaults to true, so every existing caller is unchanged.
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

jest.mock('../MonacoEditor', () => ({
  MonacoEditor: () => React.createElement('div', { 'data-testid': 'editor' }),
}));

import { AgentCodeTab } from '../AgentCode';

function renderTab(extra: { canEdit?: boolean } = {}) {
  return render(
    <AgentCodeTab
      isCreating={false}
      isEditing={false}
      agentCode="print('x')"
      onCodeChange={jest.fn()}
      onStartEdit={jest.fn()}
      onSave={jest.fn()}
      onCancel={jest.fn()}
      {...extra}
    />,
  );
}

describe('AgentCodeTab canEdit (CIT-660)', () => {
  it('shows Edit when canEdit is not passed', () => {
    renderTab();

    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
  });

  it('hides Edit when canEdit is false', () => {
    renderTab({ canEdit: false });

    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
  });
});
