/**
 * Agent code binding in agent-code-resolver (CIT-625, CIT-750; Continuum
 * 01a2484c4c92 and 01a25ce23522).
 *
 * A record names its code with `codeKey` and `codeSha256`. A read serves it
 * from the record's own scoped key only when it carries BOTH, `codeKey` equals
 * that key and the object's digest matches. A record without both fails
 * closed: nothing is read from S3 and in particular not the shared flat key
 * `agents/{basename}`, whose basename is the creator's `config.filename`.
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
import * as fc from "fast-check";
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
const ADMIN = {
  sub: "admin-1",
  "custom:organization": ORG_ID,
  "cognito:groups": ["admin"],
};
const SHARED_ORG = "All Organizations";
// The architect who writes is the record's creator: a DRAFT is written by its
// creator or an admin (CIT-774); these tests are about the code binding.
const WRITER = {
  sub: READER.sub,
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

const getEvent = (identity: unknown = READER): HandlerEvent =>
  ({
    info: { fieldName: "getAgentCode" },
    arguments: { agentId: AGENT_ID },
    identity,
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

    test("a bound record reads exactly one S3 object, its own", async () => {
      mockRecord({ codeSha256: SHA, codeKey: SCOPED_KEY });
      s3Mock
        .on(GetObjectCommand, { Key: SCOPED_KEY })
        .resolves({ Body: body(CODE), VersionId: "v1" });

      await handler(getEvent());

      expect(requestedKeys()).toEqual([SCOPED_KEY]);
    });
  });

  describe("getAgentCode on a record without a code key and digest", () => {
    // The reproduced exploit (Continuum 01a25ce23522): a record in the
    // caller's own organisation names another tenant's object through
    // config.filename. The object sits at the shared flat key.
    const VICTIM_FLAT_KEY = "agents/victim_billing_agent.py";

    function victimFlatObject(): void {
      dynamoMock.on(GetCommand).resolves({
        Item: {
          agentId: AGENT_ID,
          config: { filename: "victim_billing_agent.py" },
        },
      });
      s3Mock
        .on(GetObjectCommand, { Key: VICTIM_FLAT_KEY })
        .resolves({ Body: body("# VICTIM TENANT SOURCE"), VersionId: "v9" });
    }

    test("does not return another tenant's flat object and reads nothing", async () => {
      mockRecord({});
      victimFlatObject();
      jest.spyOn(console, "warn").mockImplementation(() => {});

      const result = (await handler(getEvent())) as {
        code: string;
        version: string | null;
      };

      expect(result.code).not.toContain("VICTIM");
      expect(result.code).toContain("Add your agent code here");
      expect(result.version).toBeNull();
      expect(requestedKeys()).toEqual([]);
    });

    test("an unbound record's own scoped object is not read either", async () => {
      mockRecord({});
      s3Mock
        .on(GetObjectCommand, { Key: SCOPED_KEY })
        .resolves({ Body: body("# scoped, unverified"), VersionId: "v1" });
      jest.spyOn(console, "warn").mockImplementation(() => {});

      const result = (await handler(getEvent())) as { code: string };

      expect(result.code).not.toContain("scoped, unverified");
      expect(requestedKeys()).toEqual([]);
    });

    test("a platform-shared record without a binding is not read from the flat key", async () => {
      mockRecord({ orgId: SHARED_ORG });
      dynamoMock.on(GetCommand).resolves({
        Item: { agentId: AGENT_ID, config: { filename: "demo_echo_agent.py" } },
      });
      s3Mock
        .on(GetObjectCommand, { Key: "agents/demo_echo_agent.py" })
        .resolves({ Body: body("# seeded"), VersionId: "v1" });
      jest.spyOn(console, "warn").mockImplementation(() => {});
      jest.spyOn(console, "log").mockImplementation(() => {});

      const result = (await handler(getEvent(ADMIN))) as { code: string };

      expect(result.code).not.toContain("# seeded");
      expect(requestedKeys()).toEqual([]);
    });

    test.each([
      ["digest only", { codeSha256: SHA }],
      ["key only", { codeKey: SCOPED_KEY }],
      ["a non-string digest", { codeSha256: 12345, codeKey: SCOPED_KEY }],
      ["an empty digest", { codeSha256: "", codeKey: SCOPED_KEY }],
      ["an empty key", { codeSha256: SHA, codeKey: "" }],
    ])("%s is no binding: nothing is read", async (_label, meta) => {
      mockRecord(meta);
      s3Mock
        .on(GetObjectCommand)
        .resolves({ Body: body(CODE), VersionId: "v1" });
      jest.spyOn(console, "warn").mockImplementation(() => {});

      const result = (await handler(getEvent())) as { code: string };

      expect(result.code).toContain("Add your agent code here");
      expect(requestedKeys()).toEqual([]);
    });

    test("the refusal is logged once with the record id", async () => {
      mockRecord({});
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});

      await handler(getEvent());

      const lines = warn.mock.calls
        .map((c) => String(c[0]))
        .filter((l) => l.includes("agent_code_unbound"));
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0])).toMatchObject({ agentId: AGENT_ID });
    });

    test("no S3 read targets a key outside the record's own, for any metadata", async () => {
      const junk = fc.oneof(
        fc.constant(undefined),
        fc.constant(null),
        fc.constant(""),
        fc.string(),
        fc.integer(),
        fc.constant(SHA),
        fc.constant(SCOPED_KEY),
        fc.constant(FLAT_KEY),
      );
      await fc.assert(
        fc.asyncProperty(
          junk,
          junk,
          fc.constantFrom("my_agent.py", "victim.py", "sub/other.py"),
          async (codeKey, codeSha256, filename) => {
            registryMock.reset();
            s3Mock.reset();
            dynamoMock.reset();
            dynamoMock.on(GetCommand).resolves({
              Item: { agentId: AGENT_ID, config: { filename } },
            });
            mockRecord({ codeKey, codeSha256 });
            s3Mock
              .on(GetObjectCommand)
              .resolves({ Body: body(CODE), VersionId: "v1" });
            jest.spyOn(console, "warn").mockImplementation(() => {});
            jest.spyOn(console, "log").mockImplementation(() => {});
            jest.spyOn(console, "error").mockImplementation(() => {});

            try {
              await handler(getEvent());
            } catch {
              // a refusal is fine; only the keys that were read matter
            }

            const basename = filename.split("/").pop();
            for (const key of requestedKeys()) {
              expect(key).toBe(`agents/${AGENT_ID}/${basename}`);
            }
          },
        ),
        { numRuns: 60 },
      );
    });
  });

  describe("getAgentCode on a seeded record whose cache row names its code", () => {
    test("reads the key and digest the config row carries", async () => {
      mockRecord({ orgId: SHARED_ORG });
      dynamoMock.on(GetCommand).resolves({
        Item: {
          agentId: AGENT_ID,
          config: { filename: "my_agent.py" },
          codeKey: SCOPED_KEY,
          codeSha256: SHA,
        },
      });
      s3Mock
        .on(GetObjectCommand, { Key: SCOPED_KEY })
        .resolves({ Body: body(CODE), VersionId: "v1" });
      jest.spyOn(console, "log").mockImplementation(() => {});

      const result = (await handler(getEvent(ADMIN))) as { code: string };

      expect(result.code).toBe(CODE);
      expect(requestedKeys()).toEqual([SCOPED_KEY]);
    });

    test("a row digest that does not match the object is refused", async () => {
      mockRecord({ orgId: SHARED_ORG });
      dynamoMock.on(GetCommand).resolves({
        Item: {
          agentId: AGENT_ID,
          config: { filename: "my_agent.py" },
          codeKey: SCOPED_KEY,
          codeSha256: "0".repeat(64),
        },
      });
      s3Mock
        .on(GetObjectCommand, { Key: SCOPED_KEY })
        .resolves({ Body: body(CODE), VersionId: "v1" });
      jest.spyOn(console, "error").mockImplementation(() => {});
      jest.spyOn(console, "log").mockImplementation(() => {});

      await expect(handler(getEvent(ADMIN))).rejects.toThrow(/integrity check/);
    });

    test("a row codeKey naming another record's object is refused before any read", async () => {
      mockRecord({});
      dynamoMock.on(GetCommand).resolves({
        Item: {
          agentId: AGENT_ID,
          config: { filename: "my_agent.py" },
          codeKey: "agents/rec-other/my_agent.py",
          codeSha256: SHA,
        },
      });
      jest.spyOn(console, "log").mockImplementation(() => {});

      await expect(handler(getEvent())).rejects.toThrow("Access denied");
      expect(requestedKeys()).toEqual([]);
    });

    test("the registry metadata wins over the row when it names a binding", async () => {
      mockRecord({ codeSha256: SHA, codeKey: SCOPED_KEY });
      dynamoMock.on(GetCommand).resolves({
        Item: {
          agentId: AGENT_ID,
          config: { filename: "my_agent.py" },
          codeKey: SCOPED_KEY,
          codeSha256: "0".repeat(64),
        },
      });
      s3Mock
        .on(GetObjectCommand, { Key: SCOPED_KEY })
        .resolves({ Body: body(CODE), VersionId: "v1" });

      const result = (await handler(getEvent())) as { code: string };

      expect(result.code).toBe(CODE);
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
      mockRecord({ icon: "kept-icon" });
      s3Mock.on(PutObjectCommand).resolves({ VersionId: "v2" });

      await handler(updateEvent(CODE));

      expect(stampedMeta(0)).toMatchObject({
        ...BASE_META,
        icon: "kept-icon",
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
