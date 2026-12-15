/**
 * CIT-813: the AWS_LAMBDA form has a broker mode. The registry knows which
 * function ARNs look like a platform capability broker; the backend decides
 * for real (account, region and environment).
 */
import { CONNECTOR_REGISTRY, isBrokerFunctionArn } from '../connectorRegistry';

const arn = (name: string) => `arn:aws:lambda:us-east-1:123456789012:function:${name}`;

describe('isBrokerFunctionArn', () => {
  it.each(['citadel-cap-mail-dev', 'citadel-cap-http-prod', 'citadel-cap-docparse-test'])(
    'accepts %s',
    (name) => {
      expect(isBrokerFunctionArn(arn(name))).toBe(true);
    },
  );

  it.each([
    ['a customer function', arn('orders')],
    ['a name that only contains the prefix', arn('my-citadel-cap-mail-dev')],
    ['a version qualifier', `${arn('citadel-cap-mail-dev')}:3`],
    ['a wildcard', arn('citadel-cap-*')],
    ['an empty string', ''],
    ['undefined', undefined],
  ])('refuses %s', (_label, value) => {
    expect(isBrokerFunctionArn(value)).toBe(false);
  });
});

describe('AWS_LAMBDA form config in broker mode', () => {
  const lambda = CONNECTOR_REGISTRY.AWS_LAMBDA;
  const field = (name: string) =>
    [...lambda.formConfig.authFields, ...lambda.formConfig.configFields].find((f) => f.name === name);

  it('still has the ten connector types (no new type)', () => {
    expect(Object.keys(CONNECTOR_REGISTRY)).toHaveLength(10);
  });

  it('hides toolSchema and region for a broker ARN and shows them for another function', () => {
    for (const name of ['toolSchema', 'region', 'executionRoleArn']) {
      const visible = field(name)?.visibleWhen;
      expect(visible).toBeDefined();
      expect(visible!({ lambdaArn: arn('citadel-cap-mail-dev') })).toBe(false);
      expect(visible!({ lambdaArn: arn('orders') })).toBe(true);
      expect(visible!({})).toBe(true);
    }
  });

  it('offers broker settings only for a broker ARN, and they are optional', () => {
    const settings = field('brokerSettings');
    expect(settings?.type).toBe('textarea');
    expect(settings?.required).toBe(false);
    expect(settings?.visibleWhen!({ lambdaArn: arn('citadel-cap-mail-dev') })).toBe(true);
    expect(settings?.visibleWhen!({ lambdaArn: arn('orders') })).toBe(false);
    expect(settings?.visibleWhen!({})).toBe(false);
  });
});
