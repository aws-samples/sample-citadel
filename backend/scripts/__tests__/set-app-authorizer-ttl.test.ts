/**
 * Unit tests for set-app-authorizer-ttl.ts (CIT-773): the owner-run script
 * that switches the authorizer of every already-published app API to the
 * no-cache TTL. No AWS call: both clients are mocked.
 */
import {
  ApiGatewayV2Client,
  GetAuthorizersCommand,
  UpdateAuthorizerCommand,
} from "@aws-sdk/client-apigatewayv2";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

import { runSetAuthorizerTtl } from "../set-app-authorizer-ttl";
import { APP_AUTHORIZER_RESULT_TTL_SECONDS } from "../../src/utils/app-authorizer-ttl";

const apiGwMock = mockClient(ApiGatewayV2Client);
const docClientMock = mockClient(DynamoDBDocumentClient);

const APPS_TABLE = "citadel-apps-test";

function makeDeps() {
  return {
    docClient: DynamoDBDocumentClient.from(new DynamoDBClient({})),
    apiGwClient: new ApiGatewayV2Client({}),
    appsTable: APPS_TABLE,
  };
}

beforeEach(() => {
  apiGwMock.reset();
  docClientMock.reset();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("runSetAuthorizerTtl", () => {
  test("scans only PUBLISHED metadata rows that have an apiId", async () => {
    docClientMock.on(ScanCommand).resolves({ Items: [] });

    await runSetAuthorizerTtl({ apply: false }, makeDeps());

    const input = docClientMock.commandCalls(ScanCommand)[0].args[0].input;
    expect(input.TableName).toBe(APPS_TABLE);
    expect(input.FilterExpression).toContain("sortId = :meta");
    expect(input.FilterExpression).toContain("#status = :published");
    expect(input.FilterExpression).toContain("attribute_exists(apiId)");
  });

  test("dry run reports the change and writes nothing", async () => {
    docClientMock.on(ScanCommand).resolves({
      Items: [{ appId: "app-1", apiId: "api-1" }],
    });
    apiGwMock.on(GetAuthorizersCommand).resolves({
      Items: [{ AuthorizerId: "auth-1", AuthorizerResultTtlInSeconds: 300 }],
    });

    const summary = await runSetAuthorizerTtl({ apply: false }, makeDeps());

    expect(apiGwMock.commandCalls(UpdateAuthorizerCommand)).toHaveLength(0);
    expect(summary).toMatchObject({
      mode: "dry-run",
      scanned: 1,
      authorizers: 1,
      needsChange: 1,
      updated: 0,
      errors: 0,
    });
  });

  test("apply updates an authorizer whose TTL differs, setting only the TTL", async () => {
    docClientMock.on(ScanCommand).resolves({
      Items: [{ appId: "app-1", apiId: "api-1" }],
    });
    apiGwMock.on(GetAuthorizersCommand).resolves({
      Items: [{ AuthorizerId: "auth-1", AuthorizerResultTtlInSeconds: 300 }],
    });
    apiGwMock.on(UpdateAuthorizerCommand).resolves({});

    const summary = await runSetAuthorizerTtl({ apply: true }, makeDeps());

    const calls = apiGwMock.commandCalls(UpdateAuthorizerCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0].input).toEqual({
      ApiId: "api-1",
      AuthorizerId: "auth-1",
      AuthorizerResultTtlInSeconds: APP_AUTHORIZER_RESULT_TTL_SECONDS,
    });
    expect(summary).toMatchObject({ mode: "apply", updated: 1, errors: 0 });
  });

  test("treats an authorizer with no TTL field as the 300 s default and updates it", async () => {
    docClientMock.on(ScanCommand).resolves({
      Items: [{ appId: "app-1", apiId: "api-1" }],
    });
    apiGwMock.on(GetAuthorizersCommand).resolves({
      Items: [{ AuthorizerId: "auth-1" }],
    });
    apiGwMock.on(UpdateAuthorizerCommand).resolves({});

    const summary = await runSetAuthorizerTtl({ apply: true }, makeDeps());

    expect(summary.updated).toBe(1);
  });

  test("a second run updates nothing once the TTL already matches", async () => {
    docClientMock.on(ScanCommand).resolves({
      Items: [{ appId: "app-1", apiId: "api-1" }],
    });
    apiGwMock.on(GetAuthorizersCommand).resolves({
      Items: [
        {
          AuthorizerId: "auth-1",
          AuthorizerResultTtlInSeconds: APP_AUTHORIZER_RESULT_TTL_SECONDS,
        },
      ],
    });

    const summary = await runSetAuthorizerTtl({ apply: true }, makeDeps());

    expect(apiGwMock.commandCalls(UpdateAuthorizerCommand)).toHaveLength(0);
    expect(summary).toMatchObject({
      authorizers: 1,
      alreadySet: 1,
      needsChange: 0,
      updated: 0,
    });
  });

  test("follows GetAuthorizers pagination", async () => {
    docClientMock.on(ScanCommand).resolves({
      Items: [{ appId: "app-1", apiId: "api-1" }],
    });
    apiGwMock
      .on(GetAuthorizersCommand)
      .resolvesOnce({
        Items: [{ AuthorizerId: "auth-1", AuthorizerResultTtlInSeconds: 300 }],
        NextToken: "page-2",
      })
      .resolvesOnce({
        Items: [{ AuthorizerId: "auth-2", AuthorizerResultTtlInSeconds: 300 }],
      });
    apiGwMock.on(UpdateAuthorizerCommand).resolves({});

    const summary = await runSetAuthorizerTtl({ apply: true }, makeDeps());

    expect(summary.authorizers).toBe(2);
    expect(summary.updated).toBe(2);
  });

  test("follows scan pagination", async () => {
    docClientMock
      .on(ScanCommand)
      .resolvesOnce({
        Items: [{ appId: "app-1", apiId: "api-1" }],
        LastEvaluatedKey: { appId: "app-1", sortId: "METADATA" },
      })
      .resolvesOnce({ Items: [{ appId: "app-2", apiId: "api-2" }] });
    apiGwMock.on(GetAuthorizersCommand).resolves({ Items: [] });

    const summary = await runSetAuthorizerTtl({ apply: false }, makeDeps());

    expect(summary.scanned).toBe(2);
  });

  test("one failing API is counted and does not stop the others", async () => {
    docClientMock.on(ScanCommand).resolves({
      Items: [
        { appId: "app-1", apiId: "api-1" },
        { appId: "app-2", apiId: "api-2" },
      ],
    });
    apiGwMock
      .on(GetAuthorizersCommand, { ApiId: "api-1" })
      .rejects(new Error("NotFoundException"))
      .on(GetAuthorizersCommand, { ApiId: "api-2" })
      .resolves({
        Items: [{ AuthorizerId: "auth-2", AuthorizerResultTtlInSeconds: 300 }],
      });
    apiGwMock.on(UpdateAuthorizerCommand).resolves({});

    const summary = await runSetAuthorizerTtl({ apply: true }, makeDeps());

    expect(summary.errors).toBe(1);
    expect(summary.updated).toBe(1);
  });
});
