/**
 * Owner-run: set the result cache TTL of the Lambda authorizer on every
 * PUBLISHED app's existing API Gateway to the no-cache value (CIT-773).
 *
 * Apps published before CIT-773 have an authorizer with a 300 second result
 * cache keyed on the x-api-key value, so a revoked, rotated or expired key can
 * keep starting executions for up to 5 minutes. `provisionApiGateway` now
 * creates the authorizer with TTL 0 (APP_AUTHORIZER_RESULT_TTL_SECONDS); this
 * script brings the authorizers that already exist to the same value. It
 * changes no key, route, stage or endpoint, so there is no downtime.
 *
 * Reads the apps table, then GetAuthorizers on each app's API. UpdateAuthorizer
 * (the only write) is called only with `--apply`, only for an authorizer whose
 * TTL differs, and sets only AuthorizerResultTtlInSeconds. Dry run by default.
 * Idempotent: a second run updates nothing.
 *
 * Usage:
 *   ts-node backend/scripts/set-app-authorizer-ttl.ts --dry-run   (default)
 *   ts-node backend/scripts/set-app-authorizer-ttl.ts --apply
 *
 * Required env:
 *   APPS_TABLE   – DynamoDB table name for apps (citadel-apps-{env})
 *   AWS_REGION   – required (or pass --region <value>)
 *
 * Operator permissions: dynamodb:Scan on the apps table,
 * apigateway:GET on the apps' APIs, and apigateway:PATCH (UpdateAuthorizer)
 * for --apply.
 */
import {
  ApiGatewayV2Client,
  GetAuthorizersCommand,
  UpdateAuthorizerCommand,
} from "@aws-sdk/client-apigatewayv2";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { APP_AUTHORIZER_RESULT_TTL_SECONDS } from "../src/utils/app-authorizer-ttl";
import { resolveRegionOrExit } from "./lib/resolve-region";

/** What API Gateway applies when an authorizer has no TTL field. */
const API_GATEWAY_DEFAULT_TTL_SECONDS = 300;

interface PublishedApp {
  appId: string;
  apiId: string;
}

export interface SetAuthorizerTtlOptions {
  apply: boolean;
}

export interface SetAuthorizerTtlSummary {
  mode: "dry-run" | "apply";
  scanned: number;
  authorizers: number;
  alreadySet: number;
  needsChange: number;
  updated: number;
  errors: number;
}

function log(level: "info" | "error", message: string): void {
  const line = `[set-app-authorizer-ttl] ${message}`;
  if (level === "error") {
    console.error(line);
  } else {
    console.log(line);
  }
}

async function findPublishedAppsWithApi(
  docClient: DynamoDBDocumentClient,
  appsTable: string,
): Promise<PublishedApp[]> {
  const results: PublishedApp[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;

  do {
    const page = await docClient.send(
      new ScanCommand({
        TableName: appsTable,
        FilterExpression:
          "sortId = :meta AND #status = :published AND attribute_exists(apiId)",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":meta": "METADATA",
          ":published": "PUBLISHED",
        },
        ExclusiveStartKey,
      }),
    );
    for (const item of page.Items || []) {
      if (
        typeof item.appId === "string" &&
        typeof item.apiId === "string" &&
        item.apiId
      ) {
        results.push({ appId: item.appId, apiId: item.apiId });
      }
    }
    ExclusiveStartKey = page.LastEvaluatedKey as
      Record<string, unknown> | undefined;
  } while (ExclusiveStartKey);

  return results;
}

async function listAuthorizers(
  apiGwClient: ApiGatewayV2Client,
  apiId: string,
): Promise<{ id: string; ttl: number }[]> {
  const out: { id: string; ttl: number }[] = [];
  let NextToken: string | undefined;
  do {
    const page = await apiGwClient.send(
      new GetAuthorizersCommand({ ApiId: apiId, NextToken }),
    );
    for (const item of page.Items || []) {
      if (item.AuthorizerId) {
        out.push({
          id: item.AuthorizerId,
          ttl:
            item.AuthorizerResultTtlInSeconds ??
            API_GATEWAY_DEFAULT_TTL_SECONDS,
        });
      }
    }
    NextToken = page.NextToken;
  } while (NextToken);
  return out;
}

/**
 * Recon first, write only with `apply`. A failure on one app is logged and
 * counted, and the run goes on with the next app.
 */
export async function runSetAuthorizerTtl(
  options: SetAuthorizerTtlOptions,
  deps: {
    docClient: DynamoDBDocumentClient;
    apiGwClient: ApiGatewayV2Client;
    appsTable: string;
  },
): Promise<SetAuthorizerTtlSummary> {
  const { apply } = options;
  const summary: SetAuthorizerTtlSummary = {
    mode: apply ? "apply" : "dry-run",
    scanned: 0,
    authorizers: 0,
    alreadySet: 0,
    needsChange: 0,
    updated: 0,
    errors: 0,
  };
  log("info", `Mode: ${apply ? "APPLY" : "DRY-RUN"}`);

  const apps = await findPublishedAppsWithApi(deps.docClient, deps.appsTable);
  summary.scanned = apps.length;

  for (const app of apps) {
    try {
      const authorizers = await listAuthorizers(deps.apiGwClient, app.apiId);
      for (const authorizer of authorizers) {
        summary.authorizers += 1;
        if (authorizer.ttl === APP_AUTHORIZER_RESULT_TTL_SECONDS) {
          summary.alreadySet += 1;
          continue;
        }
        summary.needsChange += 1;
        log(
          "info",
          `${apply ? "SETTING" : "WOULD SET"} ${app.appId} (apiId=${app.apiId}, ` +
            `authorizerId=${authorizer.id}) TTL ${authorizer.ttl} -> ` +
            `${APP_AUTHORIZER_RESULT_TTL_SECONDS}`,
        );
        if (apply) {
          await deps.apiGwClient.send(
            new UpdateAuthorizerCommand({
              ApiId: app.apiId,
              AuthorizerId: authorizer.id,
              AuthorizerResultTtlInSeconds: APP_AUTHORIZER_RESULT_TTL_SECONDS,
            }),
          );
          summary.updated += 1;
        }
      }
    } catch (error: unknown) {
      summary.errors += 1;
      log(
        "error",
        `FAILED ${app.appId} (apiId=${app.apiId}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  log(
    "info",
    `Summary: scanned=${summary.scanned} authorizers=${summary.authorizers} ` +
      `alreadySet=${summary.alreadySet} needsChange=${summary.needsChange} ` +
      `updated=${summary.updated} errors=${summary.errors}`,
  );
  return summary;
}

export async function main(): Promise<void> {
  const { region, rest } = resolveRegionOrExit(process.argv.slice(2));
  const apply = rest.includes("--apply");

  const appsTable = process.env.APPS_TABLE;
  if (!appsTable) throw new Error("APPS_TABLE env var required");

  const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  const apiGwClient = new ApiGatewayV2Client({ region });

  const summary = await runSetAuthorizerTtl(
    { apply },
    { docClient, apiGwClient, appsTable },
  );
  if (summary.errors > 0) {
    process.exitCode = 1;
  }
}

// Same entry-point guard as backfill-app-stage-vars.ts: works under ts-node
// (CommonJS) and under Node's native TypeScript execution (ESM).
const isCjsEntrypoint =
  typeof require !== "undefined" && require.main === module;
const isEsmEntrypoint = typeof require === "undefined";

if (isCjsEntrypoint || isEsmEntrypoint) {
  main().catch((error: unknown) => {
    log(
      "error",
      `Fatal: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  });
}
