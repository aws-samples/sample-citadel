/**
 * AgentConfigTab — the Edit button follows the canEdit prop (CIT-660).
 * The prop defaults to true, so every existing caller is unchanged.
 */
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { AgentConfigTab } from '../AgentConfig';
import type { AgentConfig } from '../../services/agentConfigService';

const agent: AgentConfig = {
  agentId: 'agent-1',
  name: 'Test Agent',
  config: { name: 'Test Agent' },
  state: 'active',
  categories: [],
};

function renderTab(extra: { canEdit?: boolean } = {}) {
  return render(
    <AgentConfigTab
      agent={agent}
      isCreating={false}
      isEditing={false}
      formData={{ agentId: 'agent-1', config: { name: 'Test Agent' } }}
      onFormDataChange={jest.fn()}
      onStartEdit={jest.fn()}
      onSave={jest.fn()}
      onCancel={jest.fn()}
      {...extra}
    />,
  );
}

describe('AgentConfigTab canEdit (CIT-660)', () => {
  it('shows Edit when canEdit is not passed', () => {
    renderTab();

    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
  });

  it('shows Edit when canEdit is true', () => {
    renderTab({ canEdit: true });

    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
  });

  it('hides Edit when canEdit is false', () => {
    renderTab({ canEdit: false });

    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
  });
});
