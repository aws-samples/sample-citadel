/**
 * DynamicConnectorForm — AWS_LAMBDA broker mode (CIT-813).
 *
 * When the Lambda ARN names a capability broker (citadel-cap-<name>-<env>),
 * the form drops the execution role, tool schema and region, offers the
 * broker's own settings as JSON, and submits only lambdaArn plus those
 * settings with no credentials. Any other function keeps the old form.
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
const CUSTOMER_ARN = 'arn:aws:lambda:us-east-1:123456789012:function:orders';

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
const setValue = (id: string, value: string) => {
  const el = byId(id);
  if (!el) throw new Error(`No field ${id}`);
  fireEvent.change(el, { target: { value } });
};
const submit = async () => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /Create Integration/i }));
  });
};

afterEach(() => cleanup());

describe('DynamicConnectorForm — AWS_LAMBDA broker mode', () => {
  it('shows the execution role, tool schema and region for a customer function', () => {
    renderForm();
    setValue('lambdaArn', CUSTOMER_ARN);
    expect(byId('executionRoleArn')).not.toBeNull();
    expect(byId('toolSchema')).not.toBeNull();
    expect(byId('region')).not.toBeNull();
    expect(byId('brokerSettings')).toBeNull();
  });

  it('drops them and offers broker settings for a broker ARN', () => {
    renderForm();
    setValue('lambdaArn', BROKER_ARN);
    expect(byId('executionRoleArn')).toBeNull();
    expect(byId('toolSchema')).toBeNull();
    expect(byId('region')).toBeNull();
    expect(byId('brokerSettings')).not.toBeNull();
  });

  it('shows no Authentication heading for a broker ARN, which has no field under it (CIT-825)', () => {
    renderForm();
    setValue('lambdaArn', BROKER_ARN);
    expect(screen.queryByText('Authentication')).toBeNull();
  });

  it('keeps the Authentication heading for a customer function (CIT-825)', () => {
    renderForm();
    setValue('lambdaArn', CUSTOMER_ARN);
    expect(screen.getByText('Authentication')).toBeInTheDocument();
  });

  it('shows a refused submit as an alert inside the form (CIT-828)', async () => {
    const onSubmit = jest.fn().mockRejectedValue(new Error('The function is not a registered broker'));
    renderForm({ onSubmit });
    setValue('name', 'Docs');
    setValue('lambdaArn', BROKER_ARN);
    await submit();
    expect(screen.getByRole('alert')).toHaveTextContent('The function is not a registered broker');
  });

  it('submits a broker with only a name and the ARN: no credentials, no gateway fields', async () => {
    const { onSubmit } = renderForm();
    setValue('name', 'Docs');
    setValue('lambdaArn', BROKER_ARN);
    await submit();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const data = onSubmit.mock.calls[0][0] as ConnectorFormData;
    expect(data.credentials).toEqual({});
    expect(data.config).toEqual({ lambdaArn: BROKER_ARN });
  });

  it("merges the broker's settings into the config, with the ARN field winning", async () => {
    const { onSubmit } = renderForm();
    setValue('name', 'Mail');
    setValue('lambdaArn', BROKER_ARN);
    setValue(
      'brokerSettings',
      JSON.stringify({ allowedRecipientDomains: ['example.org'], lambdaArn: CUSTOMER_ARN }),
    );
    await submit();
    const data = onSubmit.mock.calls[0][0] as ConnectorFormData;
    expect(data.config).toEqual({
      lambdaArn: BROKER_ARN,
      allowedRecipientDomains: ['example.org'],
    });
  });

  it.each(['not json', '[1,2]', '"text"', 'null'])(
    'refuses broker settings that are not a JSON object (%s)',
    async (text) => {
      const { onSubmit } = renderForm();
      setValue('name', 'Mail');
      setValue('lambdaArn', BROKER_ARN);
      setValue('brokerSettings', text);
      await submit();
      expect(onSubmit).not.toHaveBeenCalled();
      expect(screen.getByText(/Broker settings must be a JSON object/i)).toBeInTheDocument();
    },
  );

  it('a customer function still needs the execution role, tool schema and region', async () => {
    const { onSubmit } = renderForm();
    setValue('name', 'Orders');
    setValue('lambdaArn', CUSTOMER_ARN);
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByText(/Execution Role ARN is required/i)).toBeInTheDocument();
    expect(screen.getByText(/Tool Schema \(JSON\) is required/i)).toBeInTheDocument();
  });

  it('a customer function submits the old way', async () => {
    const { onSubmit } = renderForm();
    setValue('name', 'Orders');
    setValue('lambdaArn', CUSTOMER_ARN);
    setValue('executionRoleArn', 'arn:aws:iam::123456789012:role/LambdaExecutionRole');
    setValue('toolSchema', '{"name":"t"}');
    setValue('region', 'us-east-1');
    await submit();
    const data = onSubmit.mock.calls[0][0] as ConnectorFormData;
    expect(data.credentials.executionRoleArn).toBe('arn:aws:iam::123456789012:role/LambdaExecutionRole');
    expect(data.config).toEqual({
      lambdaArn: CUSTOMER_ARN,
      toolSchema: '{"name":"t"}',
      region: 'us-east-1',
    });
  });

  it('edit mode shows the stored broker keys as JSON settings', () => {
    renderForm({
      mode: 'edit',
      initialValues: {
        name: 'Mail',
        config: { lambdaArn: BROKER_ARN, allowedRecipientDomains: ['example.org'] },
      },
    });
    expect(JSON.parse(byId('brokerSettings')!.value)).toEqual({
      allowedRecipientDomains: ['example.org'],
    });
  });
});
