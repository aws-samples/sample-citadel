/**
 * user-management-resolver-no-token-logging.test.ts — handler-level check that
 * the caller's bearer token never reaches any console sink.
 *
 * AppSync passes the caller's token to the resolver in
 * `event.request.headers.authorization` (and the identity claims can carry
 * token-shaped values). The handler logs the incoming event, so a raw
 * `console.log(JSON.stringify(event))` would write a live JWT to CloudWatch.
 */
process.env.USER_POOL_ID = "us-east-1_testpool";
process.env.ORGANISATION_TABLE = "test-orgs";
process.env.USER_ORG_MEMBERSHIP_TABLE = "test-user-org-membership";

import {
  CognitoIdentityProviderClient,
  ListGroupsCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const cognitoMock = mockClient(CognitoIdentityProviderClient);
const dynamoMock = mockClient(DynamoDBDocumentClient);

import { handler } from "../user-management-resolver";

const FAKE_TOKEN =
  "eyJhbGciOiJSUzI1NiJ9fakeheader.eyJzdWIiOiJmYWtlLXN1YiJ9fakepayload.fakesignature0123456789";
const TOKEN_PARTS = FAKE_TOKEN.split(".");

type ResolverEvent = Parameters<typeof handler>[0];

function buildEvent(fieldName: string): ResolverEvent {
  return {
    info: { fieldName },
    identity: {
      username: "caller-user",
      claims: {
        username: "caller-user",
        // Token-shaped values in claims must not be logged either.
        idToken: FAKE_TOKEN,
        "custom:session": `Bearer ${FAKE_TOKEN}`,
      },
    },
    request: {
      headers: {
        authorization: `Bearer ${FAKE_TOKEN}`,
        "x-api-key": "fake-api-key-value-0123456789",
      },
    },
    arguments: {},
  } as unknown as ResolverEvent;
}

const CONSOLE_METHODS = ["log", "info", "warn", "error"] as const;

function serialisedConsoleOutput(
  spies: jest.SpyInstance[],
): { method: string; text: string }[] {
  return spies.flatMap((spy, i) =>
    spy.mock.calls.map((args: unknown[]) => ({
      method: CONSOLE_METHODS[i],
      text: args
        .map((a) =>
          typeof a === "string"
            ? a
            : a instanceof Error
              ? `${a.name}: ${a.message}\n${a.stack ?? ""}`
              : JSON.stringify(a),
        )
        .join(" "),
    })),
  );
}

describe("user-management handler never logs the bearer token", () => {
  let spies: jest.SpyInstance[];

  beforeEach(() => {
    cognitoMock.reset();
    dynamoMock.reset();
    spies = CONSOLE_METHODS.map((m) =>
      jest.spyOn(console, m).mockImplementation(() => undefined),
    );
  });

  afterEach(() => {
    spies.forEach((s) => s.mockRestore());
  });

  function expectNoTokenLogged(): void {
    const output = serialisedConsoleOutput(spies);
    for (const { text } of output) {
      expect(text).not.toContain(FAKE_TOKEN);
      for (const part of TOKEN_PARTS) {
        expect(text).not.toContain(part);
      }
      expect(text).not.toContain("fake-api-key-value-0123456789");
    }
  }

  test("a successful field invocation logs the event without the token", async () => {
    cognitoMock
      .on(ListGroupsCommand)
      .resolves({ Groups: [{ GroupName: "admin" }, { GroupName: "dev" }] });

    const result = await handler(buildEvent("listAvailableRoles"));

    expect(result).toEqual(["admin", "dev"]);
    // The handler does log the event, so the assertion below is not vacuous.
    expect(serialisedConsoleOutput(spies).length).toBeGreaterThan(0);
    expectNoTokenLogged();
  });

  test("an error path logs the failure without the token", async () => {
    await expect(handler(buildEvent("noSuchField"))).rejects.toThrow(
      "Unknown field: noSuchField",
    );

    expect(serialisedConsoleOutput(spies).length).toBeGreaterThan(0);
    expectNoTokenLogged();
  });

  test("a downstream error whose message echoes the token is logged redacted", async () => {
    cognitoMock
      .on(ListGroupsCommand)
      .rejects(new Error(`Invalid token: Bearer ${FAKE_TOKEN}`));

    await expect(handler(buildEvent("listAvailableRoles"))).rejects.toThrow();

    expect(serialisedConsoleOutput(spies).length).toBeGreaterThan(0);
    expectNoTokenLogged();
  });
});
