/**
 * Unit tests for IdempotencyGuard.withIdempotency claim handling.
 *
 * Covers:
 *   - a failing wrapped call releases its claim with a token-conditioned
 *     DeleteItem and rethrows the original error
 *   - a failed release never masks the original error
 *   - a successful call keeps the claim as the completed marker (no delete)
 *   - a second caller during an in-flight claim gets the duplicate result
 *     and never deletes the in-flight caller's claim
 */
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { PutCommand, DeleteCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { IdempotencyGuard } from "../idempotency";

const ddbMock = mockClient(DynamoDBDocumentClient);

function conditionalCheckFailed(): Error {
  const err = new Error("The conditional request failed");
  err.name = "ConditionalCheckFailedException";
  return err;
}

describe("IdempotencyGuard.withIdempotency", () => {
  let errorSpy: jest.SpyInstance;
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    ddbMock.reset();
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    logSpy.mockRestore();
  });

  test("success keeps the claim as the completed marker and does not delete it", async () => {
    ddbMock.on(PutCommand).resolves({});
    const guard = new IdempotencyGuard("idem-table");

    const out = await guard.withIdempotency("evt-1", async () => "done");

    expect(out).toEqual({ executed: true, result: "done" });
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
    expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });

  test("claim item carries a per-attempt claimToken", async () => {
    ddbMock.on(PutCommand).resolves({});
    const guard = new IdempotencyGuard("idem-table");

    await guard.withIdempotency("evt-1", async () => "ok");

    const put = ddbMock.commandCalls(PutCommand)[0].args[0].input;
    expect(put.ConditionExpression).toBe("attribute_not_exists(eventId)");
    expect(typeof put.Item?.claimToken).toBe("string");
    expect(put.Item?.claimToken).not.toBe("");
  });

  test("failure deletes the claim, conditional on the claim token, and rethrows", async () => {
    ddbMock.on(PutCommand).resolves({});
    ddbMock.on(DeleteCommand).resolves({});
    const guard = new IdempotencyGuard("idem-table");
    const boom = new Error("transient downstream failure");

    await expect(
      guard.withIdempotency("evt-1", async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);

    const puts = ddbMock.commandCalls(PutCommand);
    const deletes = ddbMock.commandCalls(DeleteCommand);
    expect(deletes).toHaveLength(1);
    const del = deletes[0].args[0].input;
    expect(del.TableName).toBe("idem-table");
    expect(del.Key).toEqual({ eventId: "evt-1" });
    expect(del.ConditionExpression).toBe("claimToken = :claimToken");
    expect(del.ExpressionAttributeValues).toEqual({
      ":claimToken": puts[0].args[0].input.Item?.claimToken,
    });
  });

  test("after a failure releases the claim, a retry of the same event executes", async () => {
    ddbMock.on(PutCommand).resolves({});
    ddbMock.on(DeleteCommand).resolves({});
    const guard = new IdempotencyGuard("idem-table");

    await expect(
      guard.withIdempotency("evt-1", async () => {
        throw new Error("first attempt fails");
      }),
    ).rejects.toThrow("first attempt fails");

    const retry = await guard.withIdempotency("evt-1", async () => "second");
    expect(retry).toEqual({ executed: true, result: "second" });
  });

  test("a failing release is logged and does not mask the original error", async () => {
    ddbMock.on(PutCommand).resolves({});
    ddbMock.on(DeleteCommand).rejects(new Error("delete throttled"));
    const guard = new IdempotencyGuard("idem-table");
    const boom = new Error("original failure");

    await expect(
      guard.withIdempotency("evt-1", async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);

    expect(errorSpy).toHaveBeenCalled();
  });

  test("second caller during an in-flight claim gets the duplicate result and deletes nothing", async () => {
    // First caller wins the claim; the second sees the existing claim.
    ddbMock
      .on(PutCommand)
      .resolvesOnce({})
      .rejectsOnce(conditionalCheckFailed());
    const guard = new IdempotencyGuard("idem-table");

    let releaseFirst!: () => void;
    const firstInFlight = guard.withIdempotency(
      "evt-1",
      () =>
        new Promise<string>((resolve) => {
          releaseFirst = () => resolve("first-done");
        }),
    );
    // Let the first caller's claim PutItem resolve and fn start.
    await new Promise((r) => setImmediate(r));

    const fn2 = jest.fn(async () => "second");
    const second = await guard.withIdempotency("evt-1", fn2);

    expect(second).toEqual({ executed: false });
    expect(fn2).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(0);

    releaseFirst();
    await expect(firstInFlight).resolves.toEqual({
      executed: true,
      result: "first-done",
    });
    expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });

  test("a non-conditional claim error propagates and runs no fn and no delete", async () => {
    ddbMock.on(PutCommand).rejects(new Error("ProvisionedThroughputExceeded"));
    const guard = new IdempotencyGuard("idem-table");
    const fn = jest.fn(async () => "x");

    await expect(guard.withIdempotency("evt-1", fn)).rejects.toThrow(
      "ProvisionedThroughputExceeded",
    );
    expect(fn).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });
});
