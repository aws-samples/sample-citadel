import { AppSyncResolverEvent } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { isAdminFromEvent } from "../utils/auth-event";
import { assertRowOrg } from "../utils/row-org-access";
import { auditCrossOrg } from "../utils/platform-admin-audit";
import { checkLiveAuthority } from "../utils/live-authz-read";

/**
 * Shared subscription-connect authorization resolver for the two
 * backend-stack subscription fields that were previously ungated:
 *
 *   - onWorkflowProgress(executionId: ID!)
 *     Loads the execution row → delegates to assertProjectAccess via the
 *     execution's projectId.
 *
 *   - onAppStatusChange(appId: ID!)
 *     Loads the app metadata row → delegates to assertRowOrg via the
 *     app's orgId.
 *
 * A single Lambda with a field-name switch handles both. Unknown field
 * names and missing/empty arguments fail closed.
 *
 * CIT-463: ALSO runs the live membership check (utils/live-authz-read.ts),
 * same as chatter-subscription-authorizer.ts — the UserOrgMembership row,
 * not the token's claim — and refuses the subscribe when the caller's
 * session has been revoked or their membership has moved. Always strict,
 * no SSM-staged mode. An admin bypasses the row lookup/assertRowOrg (as
 * before), but the live check still runs for them: a demoted admin's
 * stale token still carries the admin group, and only the revocation
 * watermark refuses it.
 */
export class BackendSubscriptionError extends Error {
  constructor(message = "Access denied: cross-tenant subscription") {
    super(message);
    this.name = "BackendSubscriptionError";
  }
}

const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient);

interface SubscriptionArgs {
  executionId?: string;
  appId?: string;
}

type SubscriptionAuthEvent = AppSyncResolverEvent<SubscriptionArgs>;

/**
 * Platform-admin audit (CIT-657). An admin skips the row lookup below, so the
 * organisation of the row they subscribe to is not known there: read the row
 * for the audit only. Never changes the decision and never throws.
 */
async function auditAdminSubscription(
  event: SubscriptionAuthEvent,
  site: string,
  tableName: string | undefined,
  key: Record<string, string>,
): Promise<void> {
  if (!tableName) return;
  try {
    const result = await docClient.send(
      new GetCommand({ TableName: tableName, Key: key }),
    );
    auditCrossOrg(event, site, "read", result.Item?.orgId);
  } catch (err) {
    console.error("subscription admin audit: row lookup failed", err);
  }
}

async function authorizeWorkflowProgress(
  event: SubscriptionAuthEvent,
): Promise<null> {
  const executionId = event.arguments?.executionId;
  if (!executionId) {
    throw new BackendSubscriptionError();
  }

  if (!isAdminFromEvent(event)) {
    const executionsTable = process.env.EXECUTIONS_TABLE;
    if (!executionsTable) {
      throw new BackendSubscriptionError();
    }

    let execution: Record<string, unknown> | undefined;
    try {
      const result = await docClient.send(
        new GetCommand({
          TableName: executionsTable,
          Key: { executionId },
        }),
      );
      execution = result.Item as Record<string, unknown> | undefined;
    } catch (err) {
      console.error("onWorkflowProgress: execution lookup failed", {
        executionId,
        err,
      });
      throw new BackendSubscriptionError();
    }

    if (!execution) {
      throw new BackendSubscriptionError();
    }

    // Executions carry orgId — use assertRowOrg for org-level check
    try {
      await assertRowOrg(execution as { orgId?: unknown }, event, "read");
    } catch {
      console.warn("onWorkflowProgress subscription refused", {
        executionId,
      });
      throw new BackendSubscriptionError();
    }
  } else {
    await auditAdminSubscription(
      event,
      "backend-subscription-authorizer#authorizeWorkflowProgress",
      process.env.EXECUTIONS_TABLE,
      { executionId },
    );
  }

  const liveDecision = await checkLiveAuthority(event);
  if (!liveDecision.allowed) {
    console.warn(
      "onWorkflowProgress subscription refused: live membership check failed",
      {
        executionId,
        reason: liveDecision.reason,
      },
    );
    throw new BackendSubscriptionError();
  }

  return null;
}

async function authorizeAppStatusChange(
  event: SubscriptionAuthEvent,
): Promise<null> {
  const appId = event.arguments?.appId;
  if (!appId) {
    throw new BackendSubscriptionError();
  }

  if (!isAdminFromEvent(event)) {
    const appsTable = process.env.APPS_TABLE;
    if (!appsTable) {
      throw new BackendSubscriptionError();
    }

    let app: Record<string, unknown> | undefined;
    try {
      const result = await docClient.send(
        new GetCommand({
          TableName: appsTable,
          Key: { appId },
        }),
      );
      app = result.Item as Record<string, unknown> | undefined;
    } catch (err) {
      console.error("onAppStatusChange: app lookup failed", { appId, err });
      throw new BackendSubscriptionError();
    }

    if (!app) {
      throw new BackendSubscriptionError();
    }

    try {
      await assertRowOrg(app as { orgId?: unknown }, event, "read");
    } catch {
      console.warn("onAppStatusChange subscription refused", { appId });
      throw new BackendSubscriptionError();
    }
  } else {
    await auditAdminSubscription(
      event,
      "backend-subscription-authorizer#authorizeAppStatusChange",
      process.env.APPS_TABLE,
      { appId },
    );
  }

  const liveDecision = await checkLiveAuthority(event);
  if (!liveDecision.allowed) {
    console.warn(
      "onAppStatusChange subscription refused: live membership check failed",
      {
        appId,
        reason: liveDecision.reason,
      },
    );
    throw new BackendSubscriptionError();
  }

  return null;
}

export const handler = async (event: SubscriptionAuthEvent): Promise<null> => {
  const fieldName = event.info?.fieldName;

  switch (fieldName) {
    case "onWorkflowProgress":
      return authorizeWorkflowProgress(event);
    case "onAppStatusChange":
      return authorizeAppStatusChange(event);
    default:
      throw new BackendSubscriptionError();
  }
};
