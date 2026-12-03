/**
 * Utility for publishing AppSync mutations (e.g., for triggering subscriptions).
 * Uses AWS SigV4 signed HTTP requests to call @aws_iam mutations.
 */
import { SignatureV4 } from "@smithy/signature-v4";
import { Sha256 } from "@aws-crypto/sha256-js";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { HttpRequest } from "@smithy/protocol-http";
import { INVALIDATION_PART_COUNT } from "./subscription-invalidation";

const APPSYNC_ENDPOINT = process.env.APPSYNC_ENDPOINT;
const AWS_REGION =
  process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || "us-west-2";

export interface AppStatusEventInput {
  appId: string;
  previousStatus: string;
  newStatus: string;
  timestamp: string;
}

/**
 * Calls the publishAppStatusEvent AppSync mutation to trigger onAppStatusChange subscriptions.
 * Uses IAM SigV4 signing since the mutation has @aws_iam authorization.
 * Best-effort — failures are logged but do not block the status transition.
 */
export async function publishAppStatusEvent(
  input: AppStatusEventInput,
): Promise<void> {
  if (!APPSYNC_ENDPOINT) {
    console.warn(
      "APPSYNC_ENDPOINT not configured, skipping publishAppStatusEvent",
    );
    return;
  }

  const mutation = `
    mutation PublishAppStatusEvent($input: AppStatusEventInput!) {
      publishAppStatusEvent(input: $input) {
        appId
        previousStatus
        newStatus
        timestamp
      }
    }
  `;

  const body = JSON.stringify({
    query: mutation,
    variables: { input },
  });

  try {
    const url = new URL(APPSYNC_ENDPOINT);

    const request = new HttpRequest({
      method: "POST",
      hostname: url.hostname,
      path: url.pathname,
      headers: {
        "Content-Type": "application/json",
        host: url.hostname,
      },
      body,
    });

    const signer = new SignatureV4({
      credentials: defaultProvider(),
      region: AWS_REGION,
      service: "appsync",
      sha256: Sha256,
    });

    const signed = await signer.sign(request);

    const response = await fetch(APPSYNC_ENDPOINT, {
      method: "POST",
      headers: signed.headers as Record<string, string>,
      body,
    });

    if (!response.ok) {
      const text = await response.text();
      console.error(
        "AppSync publishAppStatusEvent failed:",
        response.status,
        text,
      );
    } else {
      console.log("AppSync publishAppStatusEvent succeeded for", input.appId);
    }
  } catch (error) {
    console.error("AppSync publishAppStatusEvent error (non-fatal):", error);
  }
}

/**
 * Calls the invalidateUserSubscriptions AppSync mutation (CIT-463) to
 * force-close every open subscription a user holds (the fields listed in
 * subscription-invalidation.ts) after a membership or role change.
 * @aws_iam on the schema field, so this signs with the caller's own
 * execution-role credentials (the same SigV4 pattern as
 * publishAppStatusEvent above).
 *
 * AppSync allows 5 invalidateSubscriptions calls per request and more fields
 * than that register the filter, so the mutation takes a `part` and this
 * sends one request per part, in parallel. A part that fails is logged and
 * does not stop the others.
 *
 * Best-effort: a failure here must never block or roll back the role/org
 * change that triggered it. The live membership check
 * (utils/live-authz-core.ts) at subscribe time is the fail-closed backstop
 * for a subscriber this call fails to reach.
 */
export async function invalidateUserSubscriptions(sub: string): Promise<void> {
  if (!APPSYNC_ENDPOINT) {
    console.warn(
      "APPSYNC_ENDPOINT not configured, skipping invalidateUserSubscriptions",
    );
    return;
  }

  await Promise.all(
    Array.from({ length: INVALIDATION_PART_COUNT }, (_, part) =>
      invalidateUserSubscriptionsPart(APPSYNC_ENDPOINT, sub, part),
    ),
  );
}

async function invalidateUserSubscriptionsPart(
  endpoint: string,
  sub: string,
  part: number,
): Promise<void> {
  const mutation = `
    mutation InvalidateUserSubscriptions($sub: ID!, $part: Int) {
      invalidateUserSubscriptions(sub: $sub, part: $part) {
        sub
      }
    }
  `;

  const body = JSON.stringify({ query: mutation, variables: { sub, part } });

  try {
    const url = new URL(endpoint);

    const request = new HttpRequest({
      method: "POST",
      hostname: url.hostname,
      path: url.pathname,
      headers: {
        "Content-Type": "application/json",
        host: url.hostname,
      },
      body,
    });

    const signer = new SignatureV4({
      credentials: defaultProvider(),
      region: AWS_REGION,
      service: "appsync",
      sha256: Sha256,
    });

    const signed = await signer.sign(request);

    const response = await fetch(endpoint, {
      method: "POST",
      headers: signed.headers as Record<string, string>,
      body,
    });

    if (!response.ok) {
      const text = await response.text();
      console.error(
        `AppSync invalidateUserSubscriptions part ${part} failed:`,
        response.status,
        text,
      );
    }
  } catch (error) {
    console.error(
      `AppSync invalidateUserSubscriptions part ${part} error (non-fatal):`,
      error,
    );
  }
}
