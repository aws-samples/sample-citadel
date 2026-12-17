/**
 * Doubles for the Databricks and Snowflake SDKs that have the two hooks the
 * egress guard relies on (CIT-859), so adapter tests that replace the SDK
 * still run the adapter's own guard wiring:
 *
 * - the Databricks client has `createConnectionProvider`, which the adapter
 *   patches before `connect` (the real driver calls it from `connect`);
 * - the Snowflake connection asks for an agent from the `agentClass` option
 *   when it connects, as the real SDK does for every HTTP request.
 *
 * The real SDKs are exercised in `datastore-sdk-egress.test.ts`.
 */

type AsyncFn = (...args: never[]) => unknown;

export interface FakeDatabricksClient {
  connect: AsyncFn;
  close: AsyncFn;
  createConnectionProvider: (options: unknown) => unknown;
}

export function fakeDatabricksClient(
  connect: AsyncFn,
  close: AsyncFn,
): FakeDatabricksClient {
  return {
    connect,
    close,
    createConnectionProvider: () => ({
      createHttpsAgent: () => undefined,
      createHttpAgent: () => undefined,
      getThriftConnection: async () => ({ config: {} }),
    }),
  };
}

export interface FakeSnowflakeConnection {
  connect: (cb: (err?: unknown) => void) => void;
  destroy: AsyncFn;
}

export function fakeSnowflakeConnection(
  connect: (cb: (err?: unknown) => void) => void,
  destroy: AsyncFn,
  options: unknown,
): FakeSnowflakeConnection {
  const agentClass = (
    options as { agentClass?: (o: { protocol: string }) => unknown } | undefined
  )?.agentClass;
  return {
    connect: (cb) => {
      agentClass?.({ protocol: "https:" });
      connect(cb);
    },
    destroy,
  };
}
