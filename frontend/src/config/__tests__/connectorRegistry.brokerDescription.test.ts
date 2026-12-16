/**
 * CIT-846: the registry's AWS_LAMBDA entry carries one short sentence on what
 * a capability broker does, which the card shows when the integration has no
 * description of its own.
 */
import { CONNECTOR_REGISTRY } from '../connectorRegistry';

describe('AWS_LAMBDA brokerDescription', () => {
  const text = CONNECTOR_REGISTRY.AWS_LAMBDA.brokerDescription;

  it('is one short sentence about a capability broker', () => {
    expect(text).toMatch(/capability broker/i);
    expect(text!.length).toBeGreaterThan(20);
    expect(text!.length).toBeLessThanOrEqual(200);
  });

  it('differs from the generic connector description', () => {
    expect(text).not.toBe(CONNECTOR_REGISTRY.AWS_LAMBDA.description);
  });

  it('is on no other connector', () => {
    const others = Object.values(CONNECTOR_REGISTRY).filter((d) => d.type !== 'AWS_LAMBDA');
    expect(others.filter((d) => d.brokerDescription !== undefined)).toEqual([]);
  });
});
