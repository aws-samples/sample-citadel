/**
 * Per-app manifest lock (CIT-462 part B, decision 0c1463eb). Runs against an
 * in-memory AppsTable that implements the lock's conditional-write semantics.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

import {
  APP_LOCK_BACKOFF_MAX_MS,
  APP_LOCK_MAX_ATTEMPTS,
  APP_LOCK_SORT_VALUE,
  APP_LOCK_TTL_MS,
  AppLockContentionError,
  AppLockLostError,
  appLockKey,
  releaseAppLock,
  tryAcquireAppLock,
  withAppLock,
} from "../app-manifest-lock";
import { APP_META_SORT_VALUE } from "../apps-table-meta";
import { FakeAppsTable } from "../../lambda/__tests__/fixtures/fake-apps-table";

const ddbMock = mockClient(DynamoDBDocumentClient);
const TABLE = "citadel-apps-test";
const APP = "app-1";
const LOCK_KEY = `${APP}#LOCK`;

function makeClient(): DynamoDBDocumentClient {
  return DynamoDBDocumentClient.from(
    new DynamoDBClient({ region: "us-east-1" }),
  );
}
const noSleep = async () => undefined;

let table: FakeAppsTable;

beforeEach(() => {
  ddbMock.reset();
  table = new FakeAppsTable();
  table.install(ddbMock);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

const dc = () => makeClient();

describe("lock item shape", () => {
  test("uses the <appId>#LOCK key with a LOCK sortId, not the metadata sortId", async () => {
    const held = await tryAcquireAppLock(dc(), TABLE, APP);

    expect(held).not.toBeNull();
    const row = table.get(LOCK_KEY);
    expect(appLockKey(APP)).toBe(LOCK_KEY);
    expect(row?.sortId).toBe(APP_LOCK_SORT_VALUE);
    expect(row?.sortId).not.toBe(APP_META_SORT_VALUE);
    expect(row?.ownerToken).toBe(held?.token);
  });

  test("carries no orgId, createdAt or groupId, so no GSI can index it", async () => {
    await tryAcquireAppLock(dc(), TABLE, APP);

    const row = table.get(LOCK_KEY) ?? {};
    expect(row).not.toHaveProperty("orgId");
    expect(row).not.toHaveProperty("createdAt");
    expect(row).not.toHaveProperty("groupId");
  });

  test("expires after the short TTL and sets a DynamoDB ttl past that expiry", async () => {
    const t0 = 1_700_000_000_000;
    await tryAcquireAppLock(dc(), TABLE, APP, { now: () => t0 });

    const row = table.get(LOCK_KEY) ?? {};
    expect(row.expiresAtMs).toBe(t0 + APP_LOCK_TTL_MS);
    expect(APP_LOCK_TTL_MS).toBe(15_000);
    expect(Number(row.ttl)).toBeGreaterThan(Math.ceil((t0 + 15_000) / 1000));
  });
});

describe("acquire", () => {
  test("a second acquire on a live lock is refused", async () => {
    await tryAcquireAppLock(dc(), TABLE, APP);

    expect(await tryAcquireAppLock(dc(), TABLE, APP)).toBeNull();
  });

  test("locks for different apps do not block each other", async () => {
    await tryAcquireAppLock(dc(), TABLE, "app-1");

    expect(await tryAcquireAppLock(dc(), TABLE, "app-2")).not.toBeNull();
  });

  test("a stale (expired) lock is taken over", async () => {
    table.seed({
      appId: LOCK_KEY,
      sortId: "LOCK",
      ownerToken: "crashed-holder",
      expiresAtMs: Date.now() - 1,
    });

    const held = await tryAcquireAppLock(dc(), TABLE, APP);

    expect(held).not.toBeNull();
    expect(table.get(LOCK_KEY)?.ownerToken).toBe(held?.token);
  });

  test("a lock that has not yet expired is not taken over", async () => {
    table.seed({
      appId: LOCK_KEY,
      sortId: "LOCK",
      ownerToken: "live-holder",
      expiresAtMs: Date.now() + 5_000,
    });

    expect(await tryAcquireAppLock(dc(), TABLE, APP)).toBeNull();
    expect(table.get(LOCK_KEY)?.ownerToken).toBe("live-holder");
  });

  test("an infrastructure error is thrown, never read as 'lock free'", async () => {
    ddbMock.reset();
    ddbMock.rejects(new Error("ProvisionedThroughputExceededException"));

    await expect(tryAcquireAppLock(dc(), TABLE, APP)).rejects.toThrow(
      /Throughput/,
    );
  });
});

describe("release", () => {
  test("the owner's release deletes the lock", async () => {
    const held = await tryAcquireAppLock(dc(), TABLE, APP);

    expect(await releaseAppLock(dc(), TABLE, APP, held!.token)).toBe(true);
    expect(table.get(LOCK_KEY)).toBeUndefined();
  });

  test("a non-owner's release leaves the lock in place", async () => {
    const held = await tryAcquireAppLock(dc(), TABLE, APP);

    expect(await releaseAppLock(dc(), TABLE, APP, "someone-else")).toBe(false);
    expect(table.get(LOCK_KEY)?.ownerToken).toBe(held?.token);
  });

  test("a holder whose lock expired and was taken over cannot delete the new holder's lock", async () => {
    const first = await tryAcquireAppLock(dc(), TABLE, APP, {
      now: () => Date.now() - 60_000,
    });
    const second = await tryAcquireAppLock(dc(), TABLE, APP);
    expect(second).not.toBeNull();

    expect(await releaseAppLock(dc(), TABLE, APP, first!.token)).toBe(false);
    expect(table.get(LOCK_KEY)?.ownerToken).toBe(second?.token);
  });

  test("a failed delete is logged and reported, not thrown", async () => {
    const held = await tryAcquireAppLock(dc(), TABLE, APP);
    ddbMock.reset();
    ddbMock.rejects(new Error("network"));

    await expect(releaseAppLock(dc(), TABLE, APP, held!.token)).resolves.toBe(
      false,
    );
    expect(console.error).toHaveBeenCalled();
  });
});

describe("withAppLock", () => {
  test("runs fn with the lock held and releases it afterwards", async () => {
    let heldDuring: unknown;

    const out = await withAppLock(dc(), TABLE, APP, async () => {
      heldDuring = table.get(LOCK_KEY);
      return "done";
    });

    expect(out).toBe("done");
    expect(heldDuring).toBeDefined();
    expect(table.get(LOCK_KEY)).toBeUndefined();
  });

  test("releases the lock when fn throws, and rethrows", async () => {
    await expect(
      withAppLock(dc(), TABLE, APP, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(table.get(LOCK_KEY)).toBeUndefined();
  });

  test("two concurrent writers serialise: critical sections never overlap", async () => {
    let inside = 0;
    let maxInside = 0;
    const order: string[] = [];
    const writer = (name: string) =>
      withAppLock(
        dc(),
        TABLE,
        APP,
        async () => {
          inside += 1;
          maxInside = Math.max(maxInside, inside);
          order.push(`${name}:start`);
          await new Promise((r) => setTimeout(r, 40));
          order.push(`${name}:end`);
          inside -= 1;
        },
        { backoffBaseMs: 30 },
      );

    await Promise.all([writer("a"), writer("b")]);

    expect(maxInside).toBe(1);
    expect(order).toHaveLength(4);
    // One writer finishes before the other starts.
    expect(order[0].split(":")[0]).toBe(order[1].split(":")[0]);
    expect(table.get(LOCK_KEY)).toBeUndefined();
  });

  describe("acquire retry budget", () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    // The resolver Lambda times out at 30 s (registry-stack.ts). A second
    // writer may wait for a slow registry write (UpdateRegistryRecord plus its
    // settle poll), but must keep room to run its own write afterwards.
    const RESOLVER_TIMEOUT_MS = 30_000;

    function seedOtherHolder(): void {
      table.seed({
        appId: LOCK_KEY,
        sortId: "LOCK",
        ownerToken: "other",
        expiresAtMs: Date.now() + 60_000,
      });
    }

    test("contention exhaustion throws AppLockContentionError after the attempt budget and never runs fn", async () => {
      seedOtherHolder();
      const sleeps: number[] = [];
      const fn = jest.fn();

      await expect(
        withAppLock(dc(), TABLE, APP, fn, {
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        }),
      ).rejects.toBeInstanceOf(AppLockContentionError);

      expect(fn).not.toHaveBeenCalled();
      expect(
        table.log.filter((l) => l.startsWith(`put:${LOCK_KEY}:denied`)),
      ).toHaveLength(APP_LOCK_MAX_ATTEMPTS);
      // Backoff happens between attempts only.
      expect(sleeps).toHaveLength(APP_LOCK_MAX_ATTEMPTS - 1);
      // The other holder's lock is untouched.
      expect(table.get(LOCK_KEY)?.ownerToken).toBe("other");
    });

    test("the backoff doubles from the base and is capped per sleep", async () => {
      seedOtherHolder();
      jest.spyOn(Math, "random").mockReturnValue(0); // no jitter
      const sleeps: number[] = [];

      await expect(
        withAppLock(dc(), TABLE, APP, jest.fn(), {
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        }),
      ).rejects.toBeInstanceOf(AppLockContentionError);

      expect(sleeps).toEqual([200, 400, 800, 1600, 2000, 2000]);
      expect(Math.max(...sleeps)).toBe(APP_LOCK_BACKOFF_MAX_MS);
    });

    test("jitter only shortens a sleep, so the worst case stays the nominal total", async () => {
      seedOtherHolder();
      jest.spyOn(Math, "random").mockReturnValue(0.999999);
      const sleeps: number[] = [];

      await expect(
        withAppLock(dc(), TABLE, APP, jest.fn(), {
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        }),
      ).rejects.toBeInstanceOf(AppLockContentionError);

      const nominal = [200, 400, 800, 1600, 2000, 2000];
      sleeps.forEach((ms, i) => {
        expect(ms).toBeLessThanOrEqual(nominal[i]);
        expect(ms).toBeGreaterThanOrEqual(nominal[i] * 0.7);
      });
    });

    test("the worst-case total wait covers a multi-second registry write and stays well inside the resolver timeout", async () => {
      seedOtherHolder();
      jest.spyOn(Math, "random").mockReturnValue(0);
      let waited = 0;

      await expect(
        withAppLock(dc(), TABLE, APP, jest.fn(), {
          sleep: async (ms) => {
            waited += ms;
          },
        }),
      ).rejects.toBeInstanceOf(AppLockContentionError);

      expect(waited).toBeGreaterThanOrEqual(6_000);
      expect(waited).toBeLessThanOrEqual(RESOLVER_TIMEOUT_MS / 3);
    });

    test("a writer that waits out a ~3 s registry write gets the lock instead of a conflict", async () => {
      jest.spyOn(Math, "random").mockReturnValue(0);
      const first = await tryAcquireAppLock(dc(), TABLE, APP);
      let waited = 0;

      const out = await withAppLock(dc(), TABLE, APP, async () => "got-it", {
        sleep: async (ms) => {
          waited += ms;
          // The holder's write finishes 3 s in.
          if (waited >= 3_000) {
            await releaseAppLock(dc(), TABLE, APP, first!.token);
          }
        },
      });

      expect(out).toBe("got-it");
      expect(waited).toBe(3_000);
    });
  });

  test("a crashed holder is healed: once its expiry passes the next writer proceeds", async () => {
    table.seed({
      appId: LOCK_KEY,
      sortId: "LOCK",
      ownerToken: "crashed",
      expiresAtMs: Date.now() - 1,
    });

    const out = await withAppLock(dc(), TABLE, APP, async () => "ok", {
      sleep: noSleep,
    });

    expect(out).toBe("ok");
    expect(table.get(LOCK_KEY)).toBeUndefined();
  });

  test("a retry succeeds when the holder releases between attempts", async () => {
    const first = await tryAcquireAppLock(dc(), TABLE, APP);

    const out = await withAppLock(dc(), TABLE, APP, async () => "got-it", {
      sleep: async () => {
        await releaseAppLock(dc(), TABLE, APP, first!.token);
      },
    });

    expect(out).toBe("got-it");
  });

  describe("ensureHeld", () => {
    test("does nothing while plenty of lifetime remains", async () => {
      await withAppLock(dc(), TABLE, APP, async (lock) => {
        await lock.ensureHeld();
      });

      expect(table.log.filter((l) => l.startsWith("renew:"))).toHaveLength(0);
    });

    test("renews when less than the write margin remains, keeping ownership", async () => {
      let clock = 1_000_000;
      await withAppLock(
        dc(),
        TABLE,
        APP,
        async (lock) => {
          clock += 8_000; // 7 s of the 15 s lifetime left
          await lock.ensureHeld();
          expect(Number(table.get(LOCK_KEY)?.expiresAtMs)).toBe(
            clock + APP_LOCK_TTL_MS,
          );
        },
        { now: () => clock },
      );

      expect(
        table.log.filter((l) => l === `renew:${LOCK_KEY}:ok`),
      ).toHaveLength(1);
    });

    test("throws AppLockLostError when the lock was taken over, and the new holder's lock survives", async () => {
      let clock = 1_000_000;
      await expect(
        withAppLock(
          dc(),
          TABLE,
          APP,
          async (lock) => {
            clock += 8_000;
            // Simulate expiry + takeover by another writer.
            table.seed({
              appId: LOCK_KEY,
              sortId: "LOCK",
              ownerToken: "new-holder",
              expiresAtMs: clock + 15_000,
            });
            await lock.ensureHeld();
          },
          { now: () => clock },
        ),
      ).rejects.toBeInstanceOf(AppLockLostError);

      expect(table.get(LOCK_KEY)?.ownerToken).toBe("new-holder");
    });
  });
});
