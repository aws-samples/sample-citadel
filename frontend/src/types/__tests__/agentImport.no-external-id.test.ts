/**
 * CIT-504: the frontend invocation descriptor carries no external id. The
 * platform mints one STS external id per organisation and presents it at every
 * cross-account hop, so no client builds, sends or reads one. The check is a
 * type check: `tsc` fails on the `@ts-expect-error` line below if the field
 * comes back.
 */
import type { AgentInvocationBlock } from '../agentImport';

describe('AgentInvocationBlock', () => {
  it('has no externalId field', () => {
    const base: AgentInvocationBlock = {
      protocol: 'LAMBDA_INVOKE',
      target: 'arn:aws:lambda:us-east-1:123456789012:function:agent',
      auth: { mode: 'NONE' },
      mode: 'sync',
      roleArn: 'arn:aws:iam::123456789012:role/invoke',
    };
    const withExternalId: AgentInvocationBlock = {
      ...base,
      // @ts-expect-error CIT-504: an external id is minted by the platform
      externalId: 'tenant-chosen',
    };
    expect(base.roleArn).toBeDefined();
    expect(withExternalId.protocol).toBe('LAMBDA_INVOKE');
  });
});
