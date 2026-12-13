/**
 * source.ts — the `s3://bucket/key` name an agent passes (CIT-787).
 *
 * The text is checked as written, before anything is looked up: only a plain
 * bucket name and a plain object key get through. There is no field for a
 * region, an account, an access point or a version. A name that does not
 * parse is refused with 400 `invalid_source`; whether the bucket belongs to
 * the caller's organisation is decided afterwards (handler.ts).
 */
import { CapabilityError } from "../broker";

export interface S3Source {
  readonly bucket: string;
  readonly key: string;
}

const MAX_KEY_BYTES = 1024;
const SOURCE_RE = /^s3:\/\/([^/]+)\/(.+)$/;
/** 3 to 63 characters: lower-case letters, digits, hyphens and periods. */
const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const IPV4_LIKE_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
/** Printable ASCII without `% \ ? # "` `<` `>` `|`: no escape, query or fragment. */
const KEY_CHARS_RE = /^[A-Za-z0-9._~!$&'()*+,;=:@ /-]+$/;

const invalid = () => new CapabilityError(400, "invalid_source");

export function parseS3Source(raw: unknown): S3Source {
  if (typeof raw !== "string") throw invalid();
  const m = SOURCE_RE.exec(raw);
  if (!m) throw invalid();
  const [, bucket, key] = m;

  if (
    !BUCKET_RE.test(bucket) ||
    bucket.includes("..") ||
    IPV4_LIKE_RE.test(bucket)
  ) {
    throw invalid();
  }
  if (key.length > MAX_KEY_BYTES || !KEY_CHARS_RE.test(key)) throw invalid();
  for (const segment of key.split("/")) {
    if (
      segment === "" ||
      segment === "." ||
      segment === ".." ||
      segment !== segment.trim()
    ) {
      throw invalid();
    }
  }
  return { bucket, key };
}
