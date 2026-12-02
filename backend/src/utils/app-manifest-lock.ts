/**
 * Per-app write lock for manifest read-modify-write cycles (CIT-462 part B,
 * decision 0c1463eb).
 *
 * Every app manifest write rewrites the whole registry
 * `customDescriptorContent`, so two concurrent writers used to overwrite each
 * other, and a stale copy could restore an access grant an owner had just
 * revoked. The registry's `recordVersion` cannot fence this (it is a
 * client-set label, not compare-and-set), so writers serialise on a lock item
 * in the AppsTable instead.
 *
 * Lock item shape. The AppsTable has a single-attribute partition key
 * (`appId`) and no sort key, so the lock follows the table's composite-string
 * convention (see apps-table-meta.ts):
 *
 *   { appId: "<appId>#LOCK", sortId: "LOCK", ownerToken, expiresAtMs, ttl }
 *
 * The row carries no `orgId`, `createdAt` or `groupId`, so the OrgIndex and
 * GroupIndex GSIs never contain it, and its `sortId` is not `METADATA`, so
 * the `sortId = :meta` scans (listApps all-orgs, findAppBySourceProjectId,
 * the reconciler) skip it. It is never read as app metadata.
 *
 * Correctness comes from the conditional writes, not from DynamoDB TTL:
 *  - acquire: PutItem if the row is absent OR `expiresAtMs < now`, so a
 *    crashed holder is healed as soon as its expiry passes;
 *  - renew: UpdateItem if `ownerToken` still matches;
 *  - release: DeleteItem if `ownerToken` still matches, so a holder whose
 *    lock expired and was taken over cannot delete the new holder's lock.
 * `ttl` (epoch seconds, set an hour past expiry) only lets DynamoDB garbage
 * collect rows nobody released; it is never relied on for exclusion.
 */
import { randomUUID } from "crypto";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  DeleteCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";

/** `sortId` data attribute of a lock row (never `APP_META_SORT_VALUE`). */
export const APP_LOCK_SORT_VALUE = "LOCK";
/** Suffix of the lock row's partition key: `<appId>#LOCK`. */
export const APP_LOCK_KEY_SUFFIX = "#LOCK";
/** Lock lifetime. A holder that needs longer renews (see `ensureHeld`). */
export const APP_LOCK_TTL_MS = 15_000;
/**
 * Total acquire attempts before giving up (first try + 6 retries). With the
 * backoff below the nominal wait is 200 + 400 + 800 + 1600 + 2000 + 2000 =
 * 7 s, which covers a multi-second registry write (UpdateRegistryRecord plus
 * its settle poll). It stays well inside the 30 s resolver timeout
 * (registry-stack.ts), leaving a waiter room for its own read and write once
 * it gets the lock. The earlier 3 attempts waited under 1 s, so a second
 * writer saw a conflict whenever the first write was slow.
 */
export const APP_LOCK_MAX_ATTEMPTS = 7;
/** Base of the exponential backoff between acquire attempts. */
export const APP_LOCK_BACKOFF_BASE_MS = 200;
/** Cap on a single backoff sleep. */
export const APP_LOCK_BACKOFF_MAX_MS = 2_000;
/** Share of a sleep that jitter may remove (never adds to the worst case). */
const BACKOFF_JITTER_FRACTION = 0.25;
/**
 * `ensureHeld` renews when less than this remains. A registry write can wait
 * up to ~10 s to settle, so a write must not start with less than that left.
 */
export const APP_LOCK_MIN_REMAINING_MS = 10_000;
/** Padding between expiry and DynamoDB TTL deletion (clock skew, safety). */
const TTL_PADDING_SECONDS = 3600;

export function appLockKey(appId: string): string {
  return `${appId}${APP_LOCK_KEY_SUFFIX}`;
}

/** Thrown when the lock stayed held by someone else for every attempt. */
export class AppLockContentionError extends Error {
  readonly appId: string;
  readonly attempts: number;
  constructor(appId: string, attempts: number) {
    super(`app ${appId} manifest lock is held (${attempts} attempts)`);
    this.name = "AppLockContentionError";
    this.appId = appId;
    this.attempts = attempts;
  }
}

/** Thrown by `ensureHeld` when the lock was lost (expired and taken over). */
export class AppLockLostError extends Error {
  readonly appId: string;
  constructor(appId: string) {
    super(`app ${appId} manifest lock was lost before the write`);
    this.name = "AppLockLostError";
    this.appId = appId;
  }
}

export interface AppLockOptions {
  ttlMs?: number;
  maxAttempts?: number;
  backoffBaseMs?: number;
  /** Injected for tests. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  generateToken?: () => string;
}

/**
 * Sleep before the next acquire attempt, after `attempt` failed tries:
 * `base * 2^(attempt-1)` capped at `APP_LOCK_BACKOFF_MAX_MS`, shortened by up
 * to 25% of random jitter so two losers do not retry in lockstep. Jitter only
 * subtracts, so the nominal sum is the worst-case total wait.
 */
function backoffDelayMs(attempt: number, baseMs: number): number {
  const nominal = Math.min(
    APP_LOCK_BACKOFF_MAX_MS,
    baseMs * 2 ** (attempt - 1),
  );
  return nominal * (1 - Math.random() * BACKOFF_JITTER_FRACTION);
}

function isConditionalCheckFailed(err: unknown): boolean {
  return err instanceof Error && err.name === "ConditionalCheckFailedException";
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One acquire attempt. Returns the owner token and expiry, or null when a
 * live lock is held by someone else. Any other failure (throttling, IAM)
 * throws: the write must not proceed unserialised.
 */
export async function tryAcquireAppLock(
  client: DynamoDBDocumentClient,
  tableName: string,
  appId: string,
  opts: AppLockOptions = {},
): Promise<{ token: string; expiresAtMs: number } | null> {
  const now = (opts.now ?? Date.now)();
  const token = (opts.generateToken ?? randomUUID)();
  const expiresAtMs = now + (opts.ttlMs ?? APP_LOCK_TTL_MS);
  try {
    await client.send(
      new PutCommand({
        TableName: tableName,
        Item: {
          appId: appLockKey(appId),
          sortId: APP_LOCK_SORT_VALUE,
          ownerToken: token,
          expiresAtMs,
          ttl: Math.ceil(expiresAtMs / 1000) + TTL_PADDING_SECONDS,
        },
        ConditionExpression:
          "attribute_not_exists(appId) OR expiresAtMs < :now",
        ExpressionAttributeValues: { ":now": now },
      }),
    );
    return { token, expiresAtMs };
  } catch (err) {
    if (isConditionalCheckFailed(err)) return null;
    throw err;
  }
}

/**
 * Extends the lock if `token` still owns it. False when the lock was taken
 * over (or deleted); the caller must then stop writing.
 */
export async function renewAppLock(
  client: DynamoDBDocumentClient,
  tableName: string,
  appId: string,
  token: string,
  opts: AppLockOptions = {},
): Promise<{ expiresAtMs: number } | null> {
  const now = (opts.now ?? Date.now)();
  const expiresAtMs = now + (opts.ttlMs ?? APP_LOCK_TTL_MS);
  try {
    await client.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { appId: appLockKey(appId) },
        UpdateExpression: "SET expiresAtMs = :exp, #ttl = :ttl",
        ConditionExpression: "ownerToken = :tok",
        ExpressionAttributeNames: { "#ttl": "ttl" },
        ExpressionAttributeValues: {
          ":exp": expiresAtMs,
          ":ttl": Math.ceil(expiresAtMs / 1000) + TTL_PADDING_SECONDS,
          ":tok": token,
        },
      }),
    );
    return { expiresAtMs };
  } catch (err) {
    if (isConditionalCheckFailed(err)) return null;
    throw err;
  }
}

/**
 * Deletes the lock only if `token` owns it. Returns false when it did not
 * (lost to expiry and takeover, or already gone) and also when the delete
 * itself failed: release runs in a `finally`, so it must never mask the
 * outcome of the write. An unreleased lock is healed by its expiry.
 */
export async function releaseAppLock(
  client: DynamoDBDocumentClient,
  tableName: string,
  appId: string,
  token: string,
): Promise<boolean> {
  try {
    await client.send(
      new DeleteCommand({
        TableName: tableName,
        Key: { appId: appLockKey(appId) },
        ConditionExpression: "ownerToken = :tok",
        ExpressionAttributeValues: { ":tok": token },
      }),
    );
    return true;
  } catch (err) {
    if (isConditionalCheckFailed(err)) {
      console.warn("releaseAppLock: lock no longer owned, not deleting", {
        appId,
      });
    } else {
      console.error("releaseAppLock: delete failed; lock expires on its own", {
        appId,
        err: String(err),
      });
    }
    return false;
  }
}

/** Handle passed to the function running under the lock. */
export interface HeldAppLock {
  readonly token: string;
  /**
   * Call before the slow write. Renews the lock when less than
   * `APP_LOCK_MIN_REMAINING_MS` is left; throws {@link AppLockLostError} when
   * the lock was lost, so the caller does not write unserialised.
   */
  ensureHeld(): Promise<void>;
}

/**
 * Runs `fn` while holding the app's lock. Acquires with bounded retries
 * (capped exponential backoff, `APP_LOCK_MAX_ATTEMPTS` tries, about 7 s in
 * the worst case) and throws
 * {@link AppLockContentionError} when every attempt found a live holder.
 * Always releases (owner-conditional) when `fn` settles.
 */
export async function withAppLock<T>(
  client: DynamoDBDocumentClient,
  tableName: string,
  appId: string,
  fn: (lock: HeldAppLock) => Promise<T>,
  opts: AppLockOptions = {},
): Promise<T> {
  const maxAttempts = opts.maxAttempts ?? APP_LOCK_MAX_ATTEMPTS;
  const baseDelay = opts.backoffBaseMs ?? APP_LOCK_BACKOFF_BASE_MS;
  const sleep = opts.sleep ?? defaultSleep;
  const clock = opts.now ?? Date.now;

  let held: { token: string; expiresAtMs: number } | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    held = await tryAcquireAppLock(client, tableName, appId, opts);
    if (held) break;
    if (attempt < maxAttempts) {
      await sleep(backoffDelayMs(attempt, baseDelay));
    }
  }
  if (!held) {
    throw new AppLockContentionError(appId, maxAttempts);
  }

  const lock = held;
  const handle: HeldAppLock = {
    token: lock.token,
    async ensureHeld() {
      if (lock.expiresAtMs - clock() >= APP_LOCK_MIN_REMAINING_MS) return;
      const renewed = await renewAppLock(
        client,
        tableName,
        appId,
        lock.token,
        opts,
      );
      if (!renewed) throw new AppLockLostError(appId);
      lock.expiresAtMs = renewed.expiresAtMs;
    },
  };
  try {
    return await fn(handle);
  } finally {
    await releaseAppLock(client, tableName, appId, lock.token);
  }
}
