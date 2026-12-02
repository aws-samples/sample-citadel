/**
 * SubscriptionManager — reconnect after a server-side stream end (CIT-463).
 *
 * When membership changes the backend invalidates the user's open
 * onChatter / onFabricationEvent streams. AppSync completes the stream, the
 * manager must resubscribe (which runs the authorizer again), and a denied
 * resubscribe must STOP the loop instead of retrying a refusal.
 */

import { SubscriptionManager } from "../subscriptionManager";
import { eventBus } from "../eventBus";
import { EVENT_TYPES } from "../eventTypes";
import serverService from "../server";

jest.mock("../server", () => ({
  __esModule: true,
  default: {
    subscribe: jest.fn(),
  },
}));

interface StreamHandlers {
  onError?: (error: unknown) => void;
  onComplete?: () => void;
}

const subscribeMock = serverService.subscribe as jest.Mock;

/** The handlers the manager passed on its n-th (0-based) subscribe call. */
function handlersOf(call: number): StreamHandlers {
  return subscribeMock.mock.calls[call][3] as StreamHandlers;
}

const QUERY =
  "subscription OnChatter($orgId: ID!) { onChatter(orgId: $orgId) { id } }";

describe("SubscriptionManager reconnect (CIT-463)", () => {
  let manager: SubscriptionManager;
  let errors: Array<{ error: Error; attemptCount: number }>;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    manager = SubscriptionManager.getInstance();
    manager.clearAll();
    eventBus.clear();
    subscribeMock.mockReset().mockReturnValue(jest.fn());
    errors = [];
    eventBus.subscribe(EVENT_TYPES.SUBSCRIPTION_ERROR, (e: any) =>
      errors.push(e),
    );
    manager.initializeSubscription(
      "chatter",
      QUERY,
      { orgId: "org-a" },
      (d: any) => d?.onChatter,
    );
    manager.addLocalSubscriber("chatter");
  });

  afterEach(() => {
    manager.clearAll();
    jest.clearAllTimers();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("passes stream handlers to the server subscribe call", () => {
    expect(subscribeMock).toHaveBeenCalledTimes(1);
    expect(typeof handlersOf(0).onError).toBe("function");
    expect(typeof handlersOf(0).onComplete).toBe("function");
  });

  it("resubscribes after the server completes the stream (invalidation)", () => {
    handlersOf(0).onComplete?.();
    expect(subscribeMock).toHaveBeenCalledTimes(1); // backoff first, not immediate

    jest.advanceTimersByTime(1000);
    expect(subscribeMock).toHaveBeenCalledTimes(2);
    expect(subscribeMock.mock.calls[1][1]).toEqual({ orgId: "org-a" });
  });

  it("resubscribes after a transient (non-authorization) stream error", () => {
    handlersOf(0).onError?.(new Error("WebSocket closed"));
    jest.advanceTimersByTime(1000);
    expect(subscribeMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      "an Amplify Unauthorized error",
      {
        errors: [
          {
            errorType: "Unauthorized",
            message: "Not Authorized to access onChatter on type Subscription",
          },
        ],
      },
    ],
    [
      "an UnauthorizedException",
      {
        errors: [
          { errorType: "UnauthorizedException", message: "Permission denied" },
        ],
      },
    ],
    [
      "the authorizer refusal",
      {
        errors: [
          {
            errorType: "CrossOrgSubscriptionError",
            message: "Access denied: cross-organization subscription",
          },
        ],
      },
    ],
    [
      "a plain Error naming an authorization failure",
      new Error("Not Authorized to access onChatter"),
    ],
  ])("stops and does not resubscribe on %s", (_label, error) => {
    handlersOf(0).onError?.(error);
    jest.advanceTimersByTime(120000);

    expect(subscribeMock).toHaveBeenCalledTimes(1);
    expect(errors).toHaveLength(1);
  });

  it("does not treat an unrelated error as an authorization failure", () => {
    handlersOf(0).onError?.({
      errors: [{ errorType: "InternalFailure", message: "boom" }],
    });
    jest.advanceTimersByTime(1000);
    expect(subscribeMock).toHaveBeenCalledTimes(2);
  });

  it("stops after the bounded number of attempts when every resubscribe ends at once", () => {
    // Each new stream ends again within seconds, as a flapping connection
    // would; 20 s is longer than the longest backoff (16 s) yet far below
    // the 30 s a stream must live to earn a fresh budget.
    for (let i = 0; i < 10; i++) {
      handlersOf(subscribeMock.mock.calls.length - 1).onComplete?.();
      jest.advanceTimersByTime(20000);
    }

    // 1 initial + 5 bounded reconnect attempts.
    expect(subscribeMock).toHaveBeenCalledTimes(6);
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(errors[errors.length - 1].error.message).toMatch(
      /Max reconnection attempts/,
    );
  });

  it("a stream that lived a while before ending gets a fresh attempt budget", () => {
    for (let round = 0; round < 8; round++) {
      jest.advanceTimersByTime(60000); // the stream was healthy for a minute
      handlersOf(subscribeMock.mock.calls.length - 1).onComplete?.();
      jest.advanceTimersByTime(1000);
    }
    // Eight invalidations in a long session never exhaust the budget.
    expect(subscribeMock).toHaveBeenCalledTimes(9);
    expect(errors).toHaveLength(0);
  });

  it("ignores a late stream callback after the subscription was cleaned up", () => {
    const handlers = handlersOf(0);
    manager.cleanupSubscription("chatter");
    handlers.onComplete?.();
    jest.advanceTimersByTime(120000);
    expect(subscribeMock).toHaveBeenCalledTimes(1);
  });
});
