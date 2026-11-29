/**
 * Idempotency utility for EventBridge-triggered Lambda handlers.
 *
 * Uses a DynamoDB table to track processed event IDs with a TTL.
 * If an event has already been processed, the handler is skipped.
 *
 * The claim carries a per-attempt token. If the wrapped function throws, the
 * claim is deleted (conditional on that token) so a retry of the same event
 * can run instead of being skipped until the TTL expires. A successful run
 * leaves the claim in place as the completed marker.
 *
 * Usage:
 *   const guard = new IdempotencyGuard(tableName);
 *   await guard.withIdempotency(eventId, async () => { ... });
 */

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  PutCommand,
  DeleteCommand,
} from "@aws-sdk/lib-dynamodb";
import { randomUUID } from "crypto";

const ddbClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const DEFAULT_TTL_SECONDS = 24 * 60 * 60; // 24 hours

export class IdempotencyGuard {
  private tableName: string;
  private ttlSeconds: number;

  constructor(tableName: string, ttlSeconds: number = DEFAULT_TTL_SECONDS) {
    this.tableName = tableName;
    this.ttlSeconds = ttlSeconds;
  }

  /**
   * Execute `fn` only if `eventId` has not been processed before.
   * Returns true if the handler executed, false if it was a duplicate.
   */
  async withIdempotency<T>(
    eventId: string,
    fn: () => Promise<T>,
  ): Promise<{ executed: boolean; result?: T }> {
    const now = Math.floor(Date.now() / 1000);
    const ttl = now + this.ttlSeconds;
    const claimToken = randomUUID();

    try {
      // Conditional put — fails if the eventId already exists and hasn't expired
      await ddbClient.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            eventId,
            processedAt: new Date().toISOString(),
            ttl,
            claimToken,
          },
          ConditionExpression: "attribute_not_exists(eventId)",
        }),
      );
    } catch (error: unknown) {
      if (
        error instanceof Error &&
        error.name === "ConditionalCheckFailedException"
      ) {
        console.log(`Idempotency: skipping duplicate event ${eventId}`);
        return { executed: false };
      }
      // Unexpected error — let it propagate so the event is retried
      throw error;
    }

    try {
      const result = await fn();
      return { executed: true, result };
    } catch (fnError: unknown) {
      await this.releaseClaim(eventId, claimToken);
      throw fnError;
    }
  }

  /**
   * Delete this attempt's claim so the event can be retried. The condition on
   * the claim token keeps an attempt from removing a claim written by a later
   * attempt after this one's TTL lapsed. A failed release is logged and never
   * replaces the original error: the claim then expires with its TTL.
   */
  private async releaseClaim(
    eventId: string,
    claimToken: string,
  ): Promise<void> {
    try {
      await ddbClient.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: { eventId },
          ConditionExpression: "claimToken = :claimToken",
          ExpressionAttributeValues: { ":claimToken": claimToken },
        }),
      );
    } catch (releaseError: unknown) {
      console.error(
        `Idempotency: failed to release claim for event ${eventId}`,
        releaseError,
      );
    }
  }
}
