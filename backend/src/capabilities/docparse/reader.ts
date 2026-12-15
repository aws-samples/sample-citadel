/**
 * reader.ts — the object reader of the cap-docparse broker (CIT-787, part 2).
 *
 * The broker holds no S3 permission of its own. To read one object it assumes
 * the read-only twin role of ONE data store (`citadel-ds-ro-<dataStoreId>`,
 * src/utils/ds-read-twin.ts), with a session policy that allows `s3:GetObject`
 * on that one object, and reads the object with that session. The twin role
 * grants GetObject on the store's bucket and nothing else; the session policy
 * narrows it to the key, so the session is `role ∩ policy`.
 *
 * What decides which data store is named is not here: the handler picks it
 * from the caller's organisation (handler.ts) and hands it over. This file
 * only refuses what is unsafe to put in an ARN or a policy, never keeps a
 * credential between reads, and turns every failure into a short code that
 * carries no AWS text.
 */
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { CapabilityError } from "../broker";
import { readTwinRoleArn } from "../../utils/ds-read-twin";
import { sessionPolicyRefusal } from "../../utils/session-policy";
import type { ObjectReader, ObjectRef } from "./handler";

/** Fifteen minutes is the least STS allows; the session reads one object. */
const SESSION_SECONDS = 900;

/** Credentials as the S3 client takes them. */
export interface SessionCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
}

/** The part of a client the reader uses. */
interface Sender {
  send(command: unknown): Promise<unknown>;
}

export interface TwinReaderDeps {
  /** The account that holds the twin roles (the platform's own). */
  accountId: string;
  sts: Sender;
  /** An S3 client that signs with the given session. */
  s3For(credentials: SessionCredentials): Sender;
}

/**
 * Escapes the characters that mean something in an IAM resource: `*`, `?` and
 * `$` (the start of a policy variable). `${*}`, `${?}` and `${$}` are IAM's own
 * spellings of the literal characters.
 */
function escapeResource(text: string): string {
  return text.replace(/[*?$]/g, (c) => `\${${c}}`);
}

/** The session policy of one read: GetObject on exactly this object. */
export function sessionPolicyForObject(bucket: string, key: string): string {
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Action: "s3:GetObject",
        Resource: `arn:aws:s3:::${bucket}/${escapeResource(key)}`,
      },
    ],
  });
}

const S3_MISSING_OR_HIDDEN: ReadonlySet<string> = new Set([
  "NoSuchKey",
  "NotFound",
  "AccessDenied",
  "AccessDeniedException",
]);

function nameOf(err: unknown): string {
  return err instanceof Error ? err.name : "";
}

async function readBody(
  body: unknown,
  maxBytes: number,
  declared: number | undefined,
): Promise<Buffer> {
  if (declared !== undefined && declared > maxBytes) {
    throw new CapabilityError(413, "object_too_large");
  }
  if (
    body === null ||
    typeof body !== "object" ||
    typeof (body as AsyncIterable<unknown>)[Symbol.asyncIterator] !== "function"
  ) {
    throw new CapabilityError(502, "read_failed");
  }
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of body as AsyncIterable<Uint8Array>) {
      total += chunk.length;
      if (total > maxBytes) throw new CapabilityError(413, "object_too_large");
      chunks.push(Buffer.from(chunk));
    }
  } catch (err) {
    if (err instanceof CapabilityError) throw err;
    throw new CapabilityError(502, "read_failed");
  }
  return Buffer.concat(chunks);
}

export function createTwinObjectReader(deps: TwinReaderDeps): ObjectReader {
  return {
    async read(ref: ObjectRef, maxBytes: number): Promise<Buffer> {
      // The ids in a role name and the key in a policy are checked before any
      // call: an id that does not fit a role name never reaches STS.
      let roleArn: string;
      try {
        roleArn = readTwinRoleArn(deps.accountId, ref.dataStoreId);
      } catch {
        throw new CapabilityError(502, "read_failed");
      }
      const policy = sessionPolicyForObject(ref.bucket, ref.key);
      if (sessionPolicyRefusal(policy)) {
        throw new CapabilityError(400, "invalid_source");
      }

      let session: SessionCredentials;
      try {
        const out = (await deps.sts.send(
          new AssumeRoleCommand({
            RoleArn: roleArn,
            RoleSessionName: `docparse-${ref.dataStoreId}`,
            DurationSeconds: SESSION_SECONDS,
            Policy: policy,
          }),
        )) as {
          Credentials?: {
            AccessKeyId?: string;
            SecretAccessKey?: string;
            SessionToken?: string;
          };
        };
        const c = out.Credentials;
        if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken) {
          throw new Error("no credentials");
        }
        session = {
          accessKeyId: c.AccessKeyId,
          secretAccessKey: c.SecretAccessKey,
          sessionToken: c.SessionToken,
        };
      } catch {
        throw new CapabilityError(503, "reader_unavailable");
      }

      let out: { Body?: unknown; ContentLength?: number };
      try {
        out = (await deps
          .s3For(session)
          .send(
            new GetObjectCommand({ Bucket: ref.bucket, Key: ref.key }),
          )) as { Body?: unknown; ContentLength?: number };
      } catch (err) {
        // Without s3:ListBucket, S3 answers AccessDenied for a key that does
        // not exist, so a missing key and a hidden one look the same here.
        if (S3_MISSING_OR_HIDDEN.has(nameOf(err))) {
          throw new CapabilityError(404, "object_not_found");
        }
        throw new CapabilityError(502, "read_failed");
      }
      return readBody(out.Body, maxBytes, out.ContentLength);
    },
  };
}

/** The reader the broker uses: real STS and S3 clients. */
export function defaultTwinObjectReader(accountId: string): ObjectReader {
  return createTwinObjectReader({
    accountId,
    sts: new STSClient({}),
    s3For: (credentials) =>
      new S3Client({ credentials, followRegionRedirects: true }),
  });
}
