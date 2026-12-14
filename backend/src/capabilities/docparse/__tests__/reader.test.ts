/**
 * reader.test.ts — CIT-787 part 2: the object reader of the cap-docparse
 * broker. It assumes the read-only twin role of ONE data store with a session
 * policy that names ONE object, then reads that object. STS and S3 are fakes:
 * no test makes an AWS call.
 */
import { CapabilityError } from "../../broker";
import { createTwinObjectReader, sessionPolicyForObject } from "../reader";

const ACCOUNT = "123456789012";
const DS = "0b6f3c1e-8f0e-4a39-9d52-3c1f6a7b9d10";
const DS_OTHER = "7c2d4e90-1b3a-4c5d-8e6f-0a1b2c3d4e5f";
const CREDS = {
  AccessKeyId: "AKIAFAKEFAKEFAKE",
  SecretAccessKey: "secret",
  SessionToken: "token",
};

interface Sent {
  name: string;
  input: Record<string, unknown>;
}

function stream(chunks: Buffer[], pulled?: { n: number }) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) {
        if (pulled) pulled.n++;
        yield c;
      }
    },
  };
}

function setup(
  opts: {
    assumeError?: Error;
    getError?: Error;
    body?: unknown;
    contentLength?: number | undefined;
    noCreds?: boolean;
  } = {},
) {
  const sts: Sent[] = [];
  const s3: Sent[] = [];
  const s3Credentials: unknown[] = [];
  const reader = createTwinObjectReader({
    accountId: ACCOUNT,
    sts: {
      send: async (cmd: unknown) => {
        const c = cmd as { constructor: { name: string }; input: object };
        sts.push({
          name: c.constructor.name,
          input: c.input as Record<string, unknown>,
        });
        if (opts.assumeError) throw opts.assumeError;
        return { Credentials: opts.noCreds ? undefined : CREDS };
      },
    },
    s3For: (credentials) => {
      s3Credentials.push(credentials);
      return {
        send: async (cmd: unknown) => {
          const c = cmd as { constructor: { name: string }; input: object };
          s3.push({
            name: c.constructor.name,
            input: c.input as Record<string, unknown>,
          });
          if (opts.getError) throw opts.getError;
          return {
            Body: "body" in opts ? opts.body : stream([Buffer.from("hello")]),
            ContentLength: "contentLength" in opts ? opts.contentLength : 5,
          };
        },
      };
    },
  });
  return { reader, sts, s3, s3Credentials };
}

const REF = { dataStoreId: DS, bucket: "citadel-acme-docs", key: "in/a.pdf" };

async function failure(p: Promise<unknown>) {
  try {
    await p;
  } catch (err) {
    if (err instanceof CapabilityError) {
      return { status: err.status, code: err.code };
    }
    throw err;
  }
  throw new Error("expected a CapabilityError");
}

describe("the session policy", () => {
  test("allows s3:GetObject on that one object and nothing else", () => {
    expect(
      JSON.parse(sessionPolicyForObject("citadel-acme-docs", "in/a b.pdf")),
    ).toEqual({
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Action: "s3:GetObject",
          Resource: "arn:aws:s3:::citadel-acme-docs/in/a b.pdf",
        },
      ],
    });
  });

  test("a * or $ in the key is a literal, not a wildcard or a policy variable", () => {
    const doc = JSON.parse(
      sessionPolicyForObject("citadel-acme-docs", "a/*/b$c${x}?.xlsx"),
    );
    expect(doc.Statement[0].Resource).toBe(
      "arn:aws:s3:::citadel-acme-docs/a/${*}/b${$}c${$}{x}${?}.xlsx",
    );
    // No bare wildcard is left in the resource.
    expect(
      (doc.Statement[0].Resource as string).replace(/\$\{[*?$]\}/g, ""),
    ).not.toMatch(/[*?]/);
  });
});

describe("reading an object", () => {
  test("assumes the twin role of that data store with a one-object session policy, for 15 minutes", async () => {
    const { reader, sts } = setup();
    await reader.read(REF, 1000);
    expect(sts).toHaveLength(1);
    expect(sts[0].name).toBe("AssumeRoleCommand");
    expect(sts[0].input.RoleArn).toBe(
      `arn:aws:iam::${ACCOUNT}:role/citadel-ds-ro-${DS}`,
    );
    expect(sts[0].input.DurationSeconds).toBe(900);
    expect(String(sts[0].input.RoleSessionName)).toMatch(
      /^docparse-[A-Za-z0-9-]{1,40}$/,
    );
    expect(JSON.parse(String(sts[0].input.Policy))).toEqual(
      JSON.parse(sessionPolicyForObject(REF.bucket, REF.key)),
    );
  });

  test("never assumes the data store's own role or any other role", async () => {
    const { reader, sts } = setup();
    await reader.read(REF, 1000);
    for (const call of sts) {
      expect(String(call.input.RoleArn)).toContain(":role/citadel-ds-ro-");
      expect(String(call.input.RoleArn)).not.toBe(
        `arn:aws:iam::${ACCOUNT}:role/citadel-ds-${DS}`,
      );
    }
  });

  test("reads the exact bucket and key with the assumed credentials, and nothing else", async () => {
    const { reader, s3, s3Credentials } = setup();
    const out = await reader.read(REF, 1000);
    expect(out.toString()).toBe("hello");
    expect(s3).toEqual([
      {
        name: "GetObjectCommand",
        input: { Bucket: REF.bucket, Key: REF.key },
      },
    ]);
    expect(s3Credentials).toEqual([
      {
        accessKeyId: CREDS.AccessKeyId,
        secretAccessKey: CREDS.SecretAccessKey,
        sessionToken: CREDS.SessionToken,
      },
    ]);
  });

  test("each read assumes the role of its own data store: no credentials are kept between reads", async () => {
    const { reader, sts } = setup();
    await reader.read(REF, 1000);
    await reader.read({ ...REF, dataStoreId: DS_OTHER }, 1000);
    await reader.read(REF, 1000);
    expect(sts.map((s) => s.input.RoleArn)).toEqual([
      `arn:aws:iam::${ACCOUNT}:role/citadel-ds-ro-${DS}`,
      `arn:aws:iam::${ACCOUNT}:role/citadel-ds-ro-${DS_OTHER}`,
      `arn:aws:iam::${ACCOUNT}:role/citadel-ds-ro-${DS}`,
    ]);
  });

  test("joins the chunks of the body", async () => {
    const { reader } = setup({
      body: stream([Buffer.from("ab"), Buffer.from("cd")]),
      contentLength: 4,
    });
    expect((await reader.read(REF, 1000)).toString()).toBe("abcd");
  });
});

describe("refusals, each before the next step", () => {
  test("a data store id that is not safe in a role name is refused before any STS call", async () => {
    const { reader, sts, s3 } = setup();
    for (const dataStoreId of ["../x", "", "a/b", "a*"]) {
      expect(await failure(reader.read({ ...REF, dataStoreId }, 1000))).toEqual(
        { status: 502, code: "read_failed" },
      );
    }
    expect(sts).toHaveLength(0);
    expect(s3).toHaveLength(0);
  });

  test("a key whose session policy is over the STS limit is refused before any STS call", async () => {
    const { reader, sts } = setup();
    const key = "*".repeat(600);
    expect(await failure(reader.read({ ...REF, key }, 1000))).toEqual({
      status: 400,
      code: "invalid_source",
    });
    expect(sts).toHaveLength(0);
  });

  test("a refusal by STS (no twin, trust missing) is reader_unavailable, with no S3 call and no error text", async () => {
    const { reader, s3 } = setup({
      assumeError: Object.assign(
        new Error(
          "User: arn:aws:sts::123456789012:assumed-role/x is not authorized",
        ),
        { name: "AccessDenied" },
      ),
    });
    const got = await failure(reader.read(REF, 1000));
    expect(got).toEqual({ status: 503, code: "reader_unavailable" });
    expect(JSON.stringify(got)).not.toContain("assumed-role");
    expect(s3).toHaveLength(0);
  });

  test("an answer from STS without credentials is reader_unavailable", async () => {
    const { reader, s3 } = setup({ noCreds: true });
    expect(await failure(reader.read(REF, 1000))).toEqual({
      status: 503,
      code: "reader_unavailable",
    });
    expect(s3).toHaveLength(0);
  });

  test.each(["NoSuchKey", "AccessDenied", "NotFound"])(
    "S3 answering %s is object_not_found (without ListBucket S3 answers AccessDenied for a missing key)",
    async (name) => {
      const { reader } = setup({
        getError: Object.assign(new Error("x"), { name }),
      });
      expect(await failure(reader.read(REF, 1000))).toEqual({
        status: 404,
        code: "object_not_found",
      });
    },
  );

  test("any other S3 failure is read_failed, without its text", async () => {
    const { reader } = setup({
      getError: Object.assign(new Error("secret detail"), {
        name: "InternalError",
      }),
    });
    const got = await failure(reader.read(REF, 1000));
    expect(got).toEqual({ status: 502, code: "read_failed" });
  });

  test("an object whose length is over the cap is refused without reading its body", async () => {
    const pulled = { n: 0 };
    const { reader } = setup({
      body: stream([Buffer.alloc(10)], pulled),
      contentLength: 11,
    });
    expect(await failure(reader.read(REF, 10))).toEqual({
      status: 413,
      code: "object_too_large",
    });
    expect(pulled.n).toBe(0);
  });

  test("a body that grows past the cap is cut off when it passes it, whatever the length said", async () => {
    const pulled = { n: 0 };
    const { reader } = setup({
      body: stream(
        [Buffer.alloc(6), Buffer.alloc(6), Buffer.alloc(6), Buffer.alloc(6)],
        pulled,
      ),
      contentLength: undefined,
    });
    expect(await failure(reader.read(REF, 10))).toEqual({
      status: 413,
      code: "object_too_large",
    });
    expect(pulled.n).toBe(2);
  });

  test("an answer with no body is read_failed", async () => {
    const { reader } = setup({ body: undefined });
    expect(await failure(reader.read(REF, 1000))).toEqual({
      status: 502,
      code: "read_failed",
    });
  });
});
