/**
 * integrationServiceBackend: every call surfaces the API's own message (CIT-829).
 *
 * AppSync rejects with a plain object that carries an `errors` list, not an
 * Error, so a rethrow of it leaves callers with no `.message` and a generic
 * fallback text.
 */
const graphql = jest.fn();
jest.mock('aws-amplify/api', () => ({ generateClient: () => ({ graphql: (...a: unknown[]) => graphql(...a) }) }));
jest.mock('../server', () => ({ withIdTokenHeader: undefined }));

import { integrationServiceBackend as svc } from '../integrationServiceBackend';

const calls: Array<[string, () => Promise<unknown>]> = [
  ['listIntegrations', () => svc.listIntegrations('Default')],
  ['createIntegration', () => svc.createIntegration({ name: 'n', config: {}, credentials: {} })],
  ['updateIntegration', () => svc.updateIntegration({ integrationId: 'i', config: {} })],
  ['connectIntegration', () => svc.connectIntegration('i')],
  ['disconnectIntegration', () => svc.disconnectIntegration('i')],
  ['deleteIntegration', () => svc.deleteIntegration('i')],
  ['testIntegration', () => svc.testIntegration('i')],
];

beforeEach(() => {
  graphql.mockReset();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('integrationServiceBackend error messages (CIT-829)', () => {
  it.each(calls)('%s rejects with an Error that carries the first AppSync message', async (name, call) => {
    graphql.mockRejectedValueOnce({ data: null, errors: [{ message: `denied in ${name}` }] });
    const error = await call().then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(`denied in ${name}`);
  });

  it.each(calls)('%s keeps the message of a plain Error (a network failure)', async (_name, call) => {
    graphql.mockRejectedValueOnce(new Error('Network error'));
    const error = await call().then(() => null, (e: unknown) => e);
    expect((error as Error).message).toBe('Network error');
  });

  it.each(calls)('%s still rejects with some message when the rejection carries none', async (_name, call) => {
    graphql.mockRejectedValueOnce({});
    const error = await call().then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message.length).toBeGreaterThan(0);
  });
});
