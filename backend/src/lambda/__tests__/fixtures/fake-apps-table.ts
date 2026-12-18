/**
 * In-memory stand-in for the AppsTable (single partition key `appId`, no sort
 * key) behind a mocked DynamoDBDocumentClient. It implements the exact
 * conditional semantics the per-app manifest lock relies on, so tests can
 * exercise real contention (two writers, expiry, owner-only release) without
 * DynamoDB. An unrecognised ConditionExpression or FilterExpression throws,
 * so a changed expression fails loudly instead of being silently accepted.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- DocumentClient command inputs are untyped records here */
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
  ScanCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient, type AwsClientStub } from "aws-sdk-client-mock";

export type Row = Record<string, unknown>;

class ConditionalCheckFailedException extends Error {
  constructor() {
    super("The conditional request failed");
    this.name = "ConditionalCheckFailedException";
  }
}

/**
 * The condition `demoteAppMetaStatus` and `setAppMetaStatusUnlessPublished`
 * send; the fake matches it verbatim.
 */
const DEMOTE_META_CONDITION =
  "attribute_exists(appId) AND (attribute_not_exists(#status) OR #status <> :published)";

const LIST_APPS_QUERY_FILTER =
  "attribute_not_exists(citadelKind) OR citadelKind = :app";
const LIST_APPS_SCAN_FILTER = `sortId = :meta AND (${LIST_APPS_QUERY_FILTER})`;

function isAppKind(row: Row, app: unknown): boolean {
  return row.citadelKind === undefined || row.citadelKind === app;
}

export class FakeAppsTable {
  readonly rows = new Map<string, Row>();
  /** Every conditional-write attempt, in order (assertions on ordering). */
  readonly log: string[] = [];

  seed(row: Row): void {
    this.rows.set(String(row.appId), { ...row });
  }

  has(appId: string): boolean {
    return this.rows.has(appId);
  }

  get(appId: string): Row | undefined {
    return this.rows.get(appId);
  }

  /** Wires this table into a `mockClient(DynamoDBDocumentClient)` stub. */
  install(stub: AwsClientStub<DynamoDBDocumentClient>): void {
    stub.on(PutCommand).callsFake(async (input) => this.put(input));
    stub.on(DeleteCommand).callsFake(async (input) => this.delete(input));
    stub.on(UpdateCommand).callsFake(async (input) => this.update(input));
    stub.on(ScanCommand).callsFake(async (input) => this.scan(input));
    stub.on(QueryCommand).callsFake(async (input) => this.query(input));
  }

  put(input: Record<string, any>): Record<string, never> {
    const key = String(input.Item.appId);
    const existing = this.rows.get(key);
    if (input.ConditionExpression !== undefined) {
      if (
        input.ConditionExpression !==
        "attribute_not_exists(appId) OR expiresAtMs < :now"
      ) {
        throw new Error(
          `fake: unknown Put condition ${input.ConditionExpression}`,
        );
      }
      const ok =
        existing === undefined ||
        Number(existing.expiresAtMs) <
          Number(input.ExpressionAttributeValues[":now"]);
      this.log.push(`put:${key}:${ok ? "ok" : "denied"}`);
      if (!ok) throw new ConditionalCheckFailedException();
    }
    this.rows.set(key, { ...input.Item });
    return {};
  }

  delete(input: Record<string, any>): Record<string, never> {
    const key = String(input.Key.appId);
    const existing = this.rows.get(key);
    if (input.ConditionExpression !== undefined) {
      if (input.ConditionExpression !== "ownerToken = :tok") {
        throw new Error(
          `fake: unknown Delete condition ${input.ConditionExpression}`,
        );
      }
      const ok =
        existing !== undefined &&
        existing.ownerToken === input.ExpressionAttributeValues[":tok"];
      this.log.push(`delete:${key}:${ok ? "ok" : "denied"}`);
      if (!ok) throw new ConditionalCheckFailedException();
    }
    this.rows.delete(key);
    return {};
  }

  update(input: Record<string, any>): Record<string, never> {
    const key = String(input.Key.appId);
    const existing = this.rows.get(key);
    if (input.ConditionExpression === undefined) {
      // Metadata mirror upsert/update (apps-table-meta): apply the SET list.
      const values = input.ExpressionAttributeValues ?? {};
      const names = input.ExpressionAttributeNames ?? {};
      const row: Row = existing ? { ...existing } : { appId: key };
      for (const part of String(input.UpdateExpression)
        .replace(/^SET\s+/, "")
        .split(",")) {
        const [lhs, rhs] = part.split("=").map((s) => s.trim());
        row[names[lhs] ?? lhs] = values[rhs];
      }
      this.rows.set(key, row);
      return {};
    }
    if (input.ConditionExpression === DEMOTE_META_CONDITION) {
      // demoteAppMetaStatus and setAppMetaStatusUnlessPublished
      // (apps-table-meta): the row must exist and must not be PUBLISHED;
      // then status (`:draft` or `:status`) and updatedAt are overwritten.
      const v = input.ExpressionAttributeValues;
      const ok = existing !== undefined && existing.status !== v[":published"];
      this.log.push(`demote:${key}:${ok ? "ok" : "denied"}`);
      if (!ok) throw new ConditionalCheckFailedException();
      this.rows.set(key, {
        ...existing,
        status: v[":draft"] ?? v[":status"],
        updatedAt: v[":now"],
      });
      return {};
    }
    if (input.ConditionExpression !== "ownerToken = :tok") {
      throw new Error(
        `fake: unknown Update condition ${input.ConditionExpression}`,
      );
    }
    const ok =
      existing !== undefined &&
      existing.ownerToken === input.ExpressionAttributeValues[":tok"];
    this.log.push(`renew:${key}:${ok ? "ok" : "denied"}`);
    if (!ok) throw new ConditionalCheckFailedException();
    this.rows.set(key, {
      ...existing,
      expiresAtMs: input.ExpressionAttributeValues[":exp"],
      ttl: input.ExpressionAttributeValues[":ttl"],
    });
    return {};
  }

  /**
   * Supports the `sortId = :meta [AND ...]` filters the resolver and reconciler
   * use, plus the listApps kind filter (CIT-544): a row passes when it carries
   * no `citadelKind` or `citadelKind = :app`.
   */
  scan(input: Record<string, any>): { Items: Row[] } {
    const filter: string | undefined = input.FilterExpression;
    const v = input.ExpressionAttributeValues ?? {};
    let items = [...this.rows.values()];
    if (filter !== undefined) {
      if (filter === "sortId = :meta") {
        items = items.filter((r) => r.sortId === v[":meta"]);
      } else if (filter === LIST_APPS_SCAN_FILTER) {
        items = items.filter(
          (r) => r.sortId === v[":meta"] && isAppKind(r, v[":app"]),
        );
      } else if (
        filter === "sortId = :meta AND sourceProjectId = :spid AND orgId = :org"
      ) {
        items = items.filter(
          (r) =>
            r.sortId === v[":meta"] &&
            r.sourceProjectId === v[":spid"] &&
            r.orgId === v[":org"],
        );
      } else {
        throw new Error(`fake: unknown Scan filter ${filter}`);
      }
    }
    return { Items: items.map((r) => ({ ...r })) };
  }

  /** OrgIndex: only rows carrying BOTH `orgId` and `createdAt` are indexed. */
  query(input: Record<string, any>): { Items: Row[] } {
    if (input.IndexName !== "OrgIndex") {
      throw new Error(`fake: unsupported index ${input.IndexName}`);
    }
    const org = input.ExpressionAttributeValues[":org"];
    const filter: string | undefined = input.FilterExpression;
    if (filter !== undefined && filter !== LIST_APPS_QUERY_FILTER) {
      throw new Error(`fake: unknown Query filter ${filter}`);
    }
    const app = input.ExpressionAttributeValues[":app"];
    return {
      Items: [...this.rows.values()]
        .filter(
          (r) =>
            r.orgId !== undefined &&
            r.createdAt !== undefined &&
            r.orgId === org &&
            (filter === undefined || isAppKind(r, app)),
        )
        .map((r) => ({ ...r })),
    };
  }
}

/**
 * Stubs the DynamoDBDocumentClient with a fresh in-memory AppsTable. For the
 * resolver suites that do not assert on DynamoDB but whose manifest writes
 * now take the per-app lock row (without it the unmocked client would try a
 * real network call).
 */
export function installFakeAppsTable(): {
  table: FakeAppsTable;
  stub: AwsClientStub<DynamoDBDocumentClient>;
} {
  const stub = mockClient(DynamoDBDocumentClient);
  const table = new FakeAppsTable();
  table.install(stub);
  return { table, stub };
}
