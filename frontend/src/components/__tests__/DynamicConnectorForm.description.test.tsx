/**
 * DynamicConnectorForm: an integration's own description (CIT-846). Optional,
 * at most 500 characters; sent on create when typed, and on edit only when it
 * changed (an emptied one is sent as an empty string, which removes it).
 */

import React from 'react';
import { render, screen, act, fireEvent, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom';

interface MockProps extends Record<string, unknown> { children?: React.ReactNode }

jest.mock('../ui/select', () => ({
  Select: ({ children }: MockProps) => React.createElement('div', null, children),
  SelectTrigger: ({ children }: MockProps) => React.createElement(React.Fragment, null, children),
  SelectValue: () => null,
  SelectContent: ({ children }: MockProps) => React.createElement(React.Fragment, null, children),
  SelectItem: ({ children }: MockProps) => React.createElement('div', null, children),
}));
jest.mock('../ui/collapsible', () => ({
  Collapsible: ({ children }: MockProps) => React.createElement('div', null, children),
  CollapsibleTrigger: ({ children }: MockProps) => React.Children.only(children),
  CollapsibleContent: ({ children }: MockProps) => React.createElement('div', null, children),
}));
jest.mock('../ui/button', () => ({
  Button: ({ children, onClick, disabled, type }: MockProps & { onClick?: () => void; disabled?: boolean; type?: string }) =>
    React.createElement('button', { onClick, disabled, type: type ?? 'button' }, children),
}));
jest.mock('../ui/input', () => ({
  Input: ({ onChange, value, type, id }: MockProps & { onChange?: React.ChangeEventHandler<HTMLInputElement>; value?: string; type?: string; id?: string }) =>
    React.createElement('input', { id, value, onChange, type: type ?? 'text' }),
}));
jest.mock('../ui/label', () => ({
  Label: ({ children, htmlFor }: MockProps & { htmlFor?: string }) =>
    React.createElement('label', { htmlFor }, children),
}));
jest.mock('../ui/textarea', () => ({
  Textarea: ({ onChange, value, id }: MockProps & { onChange?: React.ChangeEventHandler<HTMLTextAreaElement>; value?: string; id?: string }) =>
    React.createElement('textarea', { id, value, onChange }),
}));
jest.mock('../ui/alert', () => ({
  Alert: ({ children }: MockProps) => React.createElement('div', { role: 'alert' }, children),
  AlertTitle: ({ children }: MockProps) => React.createElement('div', null, children),
  AlertDescription: ({ children }: MockProps) => React.createElement('div', null, children),
}));

import { DynamicConnectorForm, type ConnectorFormData } from '../DynamicConnectorForm';
import { CONNECTOR_REGISTRY, type ConnectorType } from '../../config/connectorRegistry';

const BROKER_ARN = 'arn:aws:lambda:us-east-1:123456789012:function:citadel-cap-mail-dev';

const lambdaType: ConnectorType = (() => {
  const def = CONNECTOR_REGISTRY.AWS_LAMBDA;
  return {
    id: def.type,
    name: def.name,
    description: def.description,
    icon: def.icon,
    authMethod: def.authMethod,
    provider: def.provider,
    category: def.category,
    isPopular: def.isPopular,
  };
})();


function renderForm(overrides: Partial<React.ComponentProps<typeof DynamicConnectorForm>> = {}) {
  const onSubmit = jest.fn().mockResolvedValue(undefined);
  render(
    React.createElement(DynamicConnectorForm, {
      connectorType: lambdaType,
      mode: 'create' as const,
      onSubmit,
      ...overrides,
    } as React.ComponentProps<typeof DynamicConnectorForm>),
  );
  return { onSubmit };
}

const byId = (id: string) => document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | null;
const setValue = (id: string, value: string) => fireEvent.change(byId(id)!, { target: { value } });
const submit = async (label: RegExp) => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: label }));
  });
};
const lastSubmitted = (onSubmit: jest.Mock): ConnectorFormData => onSubmit.mock.calls[0][0];

afterEach(() => cleanup());

describe('DynamicConnectorForm: description (CIT-846)', () => {
  it('create: a typed description is submitted trimmed, next to the name', async () => {
    const { onSubmit } = renderForm();
    setValue('name', 'Docs reader');
    setValue('lambdaArn', BROKER_ARN);
    setValue('description', '  Reads PDFs  ');
    await submit(/Create Integration/i);
    expect(lastSubmitted(onSubmit).description).toBe('Reads PDFs');
  });

  it('create: no description leaves the key out', async () => {
    const { onSubmit } = renderForm();
    setValue('name', 'Docs reader');
    setValue('lambdaArn', BROKER_ARN);
    await submit(/Create Integration/i);
    expect(lastSubmitted(onSubmit)).not.toHaveProperty('description');
  });

  it('edit: the stored description is shown and, left alone, is not submitted again', async () => {
    const { onSubmit } = renderForm({
      mode: 'edit',
      initialValues: { name: 'Docs reader', description: 'Reads PDFs', credentials: {}, config: { lambdaArn: BROKER_ARN } },
    });
    expect(byId('description')!.value).toBe('Reads PDFs');
    await submit(/Update Integration/i);
    expect(lastSubmitted(onSubmit)).not.toHaveProperty('description');
  });

  it('edit: a changed description is submitted, and an emptied one is submitted as an empty string', async () => {
    const { onSubmit } = renderForm({
      mode: 'edit',
      initialValues: { name: 'Docs reader', description: 'Reads PDFs', credentials: {}, config: { lambdaArn: BROKER_ARN } },
    });
    setValue('description', '');
    await submit(/Update Integration/i);
    expect(lastSubmitted(onSubmit).description).toBe('');
  });

  it('a description over 500 characters is refused next to the field', async () => {
    const { onSubmit } = renderForm();
    setValue('name', 'Docs reader');
    setValue('lambdaArn', BROKER_ARN);
    setValue('description', 'x'.repeat(501));
    await submit(/Create Integration/i);
    expect(screen.getByRole('alert')).toHaveTextContent(/500/);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('exactly 500 characters is accepted', async () => {
    const { onSubmit } = renderForm();
    setValue('name', 'Docs reader');
    setValue('lambdaArn', BROKER_ARN);
    setValue('description', 'x'.repeat(500));
    await submit(/Create Integration/i);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});
