/**
 * Agent code binding in agent-code-resolver (CIT-625, Continuum 01a2484c4c92).
 *
 * A record the fabricator bound (it carries `codeSha256` and/or `codeKey`) is
 * read from its own scoped key only: no flat fallback, a foreign `codeKey` is
 * refused, and the object's digest must match. A legacy record (neither field)
 * keeps the flat fallback and emits the `LegacyAgentKeyFallback` metric.
 * updateAgentCode re-stamps `codeKey` / `codeSha256` after the write.
 */
import { createHash } from "crypto";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import {
  AgentRegistryControlClient,
  GetRegistryRecordCommand,
  UpdateRegistryRecordCommand,
} from "@aws-sdk/client-agent-registry-control";
import { mockClient } from "aws-sdk-client-mock";
import { Readable } from "stream";
import { sdkStreamMixin } from "@smithy/util-stream";

const dynamoMock = mockClient(DynamoDBDocumentClient);
const s3Mock = mockClient(S3Client);
const registryMock = mockClient(AgentRegistryControlClient);

import { handler } from "../agent-code-resolver";

type HandlerEvent = Parameters<typeof handler>[0];

const ORG_ID = "org-a";
const AGENT_ID = "rec-1";
const CODE = "def handler(event, context):\n    return 'ok'\n";
const SHA = createHash("sha256").update(CODE, "utf8").digest("hex");
const SCOPED_KEY = `agents/${AGENT_ID}/my_agent.py`;
const FLAT_KEY = "agents/my_agent.py";
const READER = { sub: "reader-1", "custom:organization": ORG_ID };
const WRITER = {
  sub: "writer-1",
  "custom:organization": ORG_ID,
  "cognito:groups": ["architect"],
};

// The reader created the record, so its DRAFT status does not hide it from the
// by-id visibility rule (CIT-757); these tests are about the code binding.
const BASE_META = {
  categories: [],
  icon: "",
  state: "active",
  manifest: { note: "marks record type=agent" },
  orgId: ORG_ID,
  createdBy: READER.sub,
};

function mockRecord(extra: Record<string, unknown>, status = "DRAFT"): void {
  registryMock.on(GetRegistryRecordCommand).resolves({
    recordId: AGENT_ID,
    name: AGENT_ID,
    status,
    descriptors: {
      custom: { data: JSON.stringify({ ...BASE_META, ...extra }) },
    },
  });
  registryMock.on(UpdateRegistryRecordCommand).resolves({
    recordId: AGENT_ID,
    name: AGENT_ID,
    status: "DRAFT",
  });
}

function body(content: string | Uint8Array) {
  const stream = new Readable();
  stream.push(content);
  stream.push(null);
  return sdkStreamMixin(stream);
}

function noSuchKey(): Error {
  const err = new Error("NoSuchKey");
  err.name = "NoSuchKey";
  return err;
}

const getEvent = (): HandlerEvent =>
  ({
    info: { fieldName: "getAgentCode" },
    arguments: { agentId: AGENT_ID },
    identity: READER,
  }) as unknown as HandlerEvent;

const updateEvent = (code: string): HandlerEvent =>
  ({
    info: { fieldName: "updateAgentCode" },
    arguments: { input: { agentId: AGENT_ID, code } },
    identity: WRITER,
  }) as unknown as HandlerEvent;

function requestedKeys(): string[] {
  return s3Mock
    .commandCalls(GetObjectCommand)
    .map((c) => c.args[0].input.Key as string);
}

function metricLines(spy: jest.SpyInstance, name: string): string[] {
  return spy.mock.calls
    .map((c) => String(c[0]))
    .filter((line) => line.includes(`"${name}"`) && line.includes("_aws"));
}

describe("agent-code-resolver — code binding (CIT-625)", () => {
  beforeEach(() => {
    dynamoMock.reset();
    s3Mock.reset();
    registryMock.reset();
    process.env.AGENT_BUCKET_NAME = "test-bucket";
    process.env.AGENT_CONFIG_TABLE = "test-agent-config";
    process.env.REGISTRY_ID = "test-registry-id";
    dynamoMock.on(GetCommand).resolves({
      Item: { agentId: AGENT_ID, config: { filename: "my_agent.py" } },
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.AGENT_BUCKET_NAME;
    delete process.env.AGENT_CONFIG_TABLE;
    delete process.env.REGISTRY_ID;
  });

  describe("getAgentCode on a bound record", () => {
    test("reads the scoped key and returns the code when the digest matches", async () => {
      mockRecord({ codeSha256: SHA, codeKey: SCOPED_KEY });
      s3Mock
        .on(GetObjectCommand, { Key: SCOPED_KEY })
        .resolves({ Body: body(CODE), VersionId: "v1" });

      const result = (await handler(getEvent())) as { code: string };

      expect(result.code).toBe(CODE);
      expect(requestedKeys()).toEqual([SCOPED_KEY]);
    });

    test("digest alone (no codeKey) also binds the record", async () => {
      mockRecord({ codeSha256: SHA });
      s3Mock
        .on(GetObjectCommand, { Key: SCOPED_KEY })
        .resolves({ Body: body(CODE), VersionId: "v1" });

      const result = (await handler(getEvent())) as { code: string };

      expect(result.code).toBe(CODE);
    });

    test("an uppercase digest in the metadata still matches", async () => {
      mockRecord({ codeSha256: SHA.toUpperCase(), codeKey: SCOPED_KEY });
      s3Mock
        .on(GetObjectCommand, { Key: SCOPED_KEY })
        .resolves({ Body: body(CODE), VersionId: "v1" });

      const result = (await handler(getEvent())) as { code: string };

      expect(result.code).toBe(CODE);
    });

    test("a digest mismatch is refused and the code is not returned", async () => {
      mockRecord({ codeSha256: "0".repeat(64), codeKey: SCOPED_KEY });
      s3Mock
        .on(GetObjectCommand, { Key: SCOPED_KEY })
        .resolves({ Body: body(CODE), VersionId: "v1" });
      jest.spyOn(console, "error").mockImplementation(() => {});

      await expect(handler(getEvent())).rejects.toThrow(/integrity check/);
    });

    test("a malformed digest value fails closed instead of reading as legacy", async () => {
      mockRecord({ codeSha256: 12345 });
      s3Mock
        .on(GetObjectCommand, { Key: SCOPED_KEY })
        .resolves({ Body: body(CODE), VersionId: "v1" });
      jest.spyOn(console, "error").mockImplementation(() => {});

      await expect(handler(getEvent())).rejects.toThrow(/integrity check/);
      expect(requestedKeys()).toEqual([SCOPED_KEY]);
    });

    test("a missing scoped object makes no flat read", async () => {
      mockRecord({ codeSha256: SHA, codeKey: SCOPED_KEY });
      s3Mock.on(GetObjectCommand, { Key: SCOPED_KEY }).rejects(noSuchKey());
      s3Mock
        .on(GetObjectCommand, { Key: FLAT_KEY })
        .resolves({ Body: body("# another tenant's code") });

      const result = (await handler(getEvent())) as {
        code: string;
        version: null;
      };

      expect(requestedKeys()).toEqual([SCOPED_KEY]);
      expect(result.code).not.toContain("another tenant");
      expect(result.version).toBeNull();
    });

    test("a codeKey naming another record's object is refused before any S3 read", async () => {
      mockRecord({
        codeSha256: SHA,
        codeKey: "agents/rec-other/my_agent.py",
      });
      jest.spyOn(console, "log").mockImplementation(() => {});

      await expect(handler(getEvent())).rejects.toThrow("Access denied");

      expect(requestedKeys()).toEqual([]);
    });

    test("a bound record emits no legacy-fallback metric", async () => {
      mockRecord({ codeSha256: SHA, codeKey: SCOPED_KEY });
      s3Mock
        .on(GetObjectCommand, { Key: SCOPED_KEY })
        .resolves({ Body: body(CODE), VersionId: "v1" });
      const log = jest.spyOn(console, "log").mockImplementation(() => {});

      await handler(getEvent());

      expect(metricLines(log, "LegacyAgentKeyFallback")).toEqual([]);
    });
  });

  describe("getAgentCode on a legacy record (no digest, no key)", () => {
    test("falls back to the flat key and emits LegacyAgentKeyFallback", async () => {
      mockRecord({});
      s3Mock.on(GetObjectCommand, { Key: SCOPED_KEY }).rejects(noSuchKey());
      s3Mock
        .on(GetObjectCommand, { Key: FLAT_KEY })
        .resolves({ Body: body("# seeded"), VersionId: "v-legacy" });
      const log = jest.spyOn(console, "log").mockImplementation(() => {});
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});

      const result = (await handler(getEvent())) as { code: string };

      expect(result.code).toBe("# seeded");
      expect(requestedKeys()).toEqual([SCOPED_KEY, FLAT_KEY]);
      const metrics = metricLines(log, "LegacyAgentKeyFallback");
      expect(metrics).toHaveLength(1);
      expect(JSON.parse(metrics[0])._aws.CloudWatchMetrics[0].Metrics).toEqual([
        { Name: "LegacyAgentKeyFallback", Unit: "Count" },
      ]);
      expect(
        warn.mock.calls.some((c) =>
          String(c[0]).includes("legacy_code_key_fallback"),
        ),
      ).toBe(true);
    });

    test("a scoped hit is not a fallback and emits no metric", async () => {
      mockRecord({});
      s3Mock
        .on(GetObjectCommand, { Key: SCOPED_KEY })
        .resolves({ Body: body("# scoped"), VersionId: "v1" });
      const log = jest.spyOn(console, "log").mockImplementation(() => {});

      await handler(getEvent());

      expect(metricLines(log, "LegacyAgentKeyFallback")).toEqual([]);
    });
  });

  describe("updateAgentCode re-stamps the binding", () => {
    function stampedMeta(index: number): Record<string, unknown> {
      const input = registryMock.commandCalls(UpdateRegistryRecordCommand)[
        index
      ].args[0].input as {
        descriptors?: {
          optionalValue?: {
            custom?: { optionalValue?: { data?: { optionalValue?: string } } };
          };
        };
      };
      return JSON.parse(
        input.descriptors!.optionalValue!.custom!.optionalValue!.data!
          .optionalValue!,
      );
    }

    test("writes codeKey and the digest of the new code after the S3 write", async () => {
      mockRecord({});
      const order: string[] = [];
      s3Mock.on(PutObjectCommand).callsFake(async () => {
        order.push("s3");
        return { VersionId: "v2" };
      });
      registryMock.on(UpdateRegistryRecordCommand).callsFake(async () => {
        order.push("registry");
        return { recordId: AGENT_ID, name: AGENT_ID, status: "DRAFT" };
      });

      await handler(updateEvent(CODE));

      expect(order).toEqual(["s3", "registry"]);
      const stamped = stampedMeta(0);
      expect(stamped.codeKey).toBe(SCOPED_KEY);
      expect(stamped.codeSha256).toBe(SHA);
    });

    test("the stamp keeps the record's other metadata", async () => {
      mockRecord({ createdBy: "someone" });
      s3Mock.on(PutObjectCommand).resolves({ VersionId: "v2" });

      await handler(updateEvent(CODE));

      expect(stampedMeta(0)).toMatchObject({
        ...BASE_META,
        createdBy: "someone",
      });
    });

    test("an update replaces an older digest", async () => {
      mockRecord({ codeSha256: "a".repeat(64), codeKey: SCOPED_KEY });
      s3Mock.on(PutObjectCommand).resolves({ VersionId: "v2" });

      await handler(updateEvent(CODE));

      expect(stampedMeta(0).codeSha256).toBe(SHA);
    });

    test("a record that already holds the same binding is not rewritten", async () => {
      mockRecord({ codeSha256: SHA, codeKey: SCOPED_KEY });
      s3Mock.on(PutObjectCommand).resolves({ VersionId: "v2" });

      await handler(updateEvent(CODE));

      expect(
        registryMock.commandCalls(UpdateRegistryRecordCommand),
      ).toHaveLength(0);
    });

    test("the digest covers the UTF-8 bytes that were written", async () => {
      const code = "# café ☕\nprint('ü')\n";
      mockRecord({});
      s3Mock.on(PutObjectCommand).resolves({ VersionId: "v2" });

      await handler(updateEvent(code));

      expect(stampedMeta(0).codeSha256).toBe(
        createHash("sha256").update(Buffer.from(code, "utf-8")).digest("hex"),
      );
    });

    test("a failed stamp fails the update so the caller retries", async () => {
      mockRecord({});
      s3Mock.on(PutObjectCommand).resolves({ VersionId: "v2" });
      registryMock
        .on(UpdateRegistryRecordCommand)
        .rejects(new Error("registry down"));
      jest.spyOn(console, "error").mockImplementation(() => {});

      await expect(handler(updateEvent(CODE))).rejects.toThrow(
        /Failed to update agent code/,
      );
    });

    test("an update then a read round-trips through the stamped digest", async () => {
      mockRecord({});
      s3Mock.on(PutObjectCommand).resolves({ VersionId: "v2" });
      await handler(updateEvent(CODE));
      const stamped = stampedMeta(0);

      registryMock.reset();
      mockRecord({ codeKey: stamped.codeKey, codeSha256: stamped.codeSha256 });
      s3Mock
        .on(GetObjectCommand, { Key: SCOPED_KEY })
        .resolves({ Body: body(CODE), VersionId: "v2" });

      const result = (await handler(getEvent())) as { code: string };

      expect(result.code).toBe(CODE);
    });
  });
});
