/**
 * counters.ts — per-integration rate and daily caps for a capability broker
 * (CIT-783).
 *
 * Two DynamoDB counter items per integration and capability:
 *   - a fixed one-minute window  (`...#MIN#<minutes since the epoch>`)
 *   - a UTC day                  (`...#DAY#<yyyymmdd>`)
 * Each is raised with one conditional UpdateItem (`count < limit`), so two
 * concurrent calls cannot both take the last slot. The key is built from the
 * capability and the integration id the broker resolved from the signed
 * caller; nothing in a request reaches it. Items carry a `ttl` so the table
 * prunes itself (the `ttl` attribute of the table).
 *
 * The minute counter is taken first, on its own. The day counter is taken in
 * the same transaction as the ledger row (see broker.ts), so a call is
 * admitted only when its row is written. A call that passes the minute counter
 * and then fails the day counter keeps its minute slot: caps are enforced
 * conservatively, never loosely.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import {
  COUNTER_COUNT_ATTRIBUTE,
  COUNTER_KEY_ATTRIBUTE,
  COUNTER_TTL_ATTRIBUTE,
} from "./constants";
import type { MutationItem } from "../utils/governance-ledger-writer";

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** Items outlive their window by this much, so a late write is still pruned. */
const TTL_GRACE_SECONDS = 2 * 60 * 60;

export interface CapabilityLimits {
  perMinute: number;
  perDay: number;
}

function counterTable(): string {
  const table = process.env.CAPABILITY_COUNTERS_TABLE;
  if (!table) throw new Error("CAPABILITY_COUNTERS_TABLE is not configured");
  return table;
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10).replace(/-/g, "");
}

export function minuteCounterKey(
  capability: string,
  integrationId: string,
  nowMs: number,
): string {
  return `CAP#${capability}#INT#${integrationId}#MIN#${Math.floor(nowMs / MINUTE_MS)}`;
}

export function dayCounterKey(
  capability: string,
  integrationId: string,
  nowMs: number,
): string {
  return `CAP#${capability}#INT#${integrationId}#DAY#${utcDay(nowMs)}`;
}

function windowEndSeconds(nowMs: number, windowMs: number): number {
  return (Math.floor(nowMs / windowMs) + 1) * (windowMs / 1000);
}

function counterUpdate(key: string, limit: number, ttl: number) {
  return {
    TableName: counterTable(),
    Key: { [COUNTER_KEY_ATTRIBUTE]: key },
    UpdateExpression: "ADD #count :one SET #ttl = :ttl",
    ConditionExpression: "attribute_not_exists(#count) OR #count < :limit",
    ExpressionAttributeNames: {
      "#count": COUNTER_COUNT_ATTRIBUTE,
      "#ttl": COUNTER_TTL_ATTRIBUTE,
    },
    ExpressionAttributeValues: { ":one": 1, ":limit": limit, ":ttl": ttl },
  };
}

function isConditionFailure(err: unknown): boolean {
  return err instanceof Error && err.name === "ConditionalCheckFailedException";
}

/**
 * Takes one slot of the current minute window. Resolves `false` when the
 * window is full; throws on any other failure (the broker refuses on both).
 */
export async function takeMinuteSlot(
  capability: string,
  integrationId: string,
  limits: CapabilityLimits,
  nowMs: number,
): Promise<boolean> {
  const ttl = windowEndSeconds(nowMs, MINUTE_MS) + TTL_GRACE_SECONDS;
  try {
    await docClient.send(
      new UpdateCommand(
        counterUpdate(
          minuteCounterKey(capability, integrationId, nowMs),
          limits.perMinute,
          ttl,
        ),
      ),
    );
    return true;
  } catch (err) {
    if (isConditionFailure(err)) return false;
    throw err;
  }
}

/**
 * The day counter as a TransactWriteItems item, to commit together with the
 * ledger row. If the day is full the transaction is cancelled and nothing is
 * written.
 */
export function daySlotMutation(
  capability: string,
  integrationId: string,
  limits: CapabilityLimits,
  nowMs: number,
): MutationItem {
  const ttl = windowEndSeconds(nowMs, DAY_MS) + TTL_GRACE_SECONDS;
  return {
    Update: counterUpdate(
      dayCounterKey(capability, integrationId, nowMs),
      limits.perDay,
      ttl,
    ),
  };
}
