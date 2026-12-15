/**
 * handler.ts — the cap-docparse capability (CIT-787).
 *
 * An agent asks for `{ source: "s3://bucket/key" }` and gets the text or the
 * values of the document back. In this order, and each step refuses before the
 * next one runs:
 *
 *   1. the request has only `source`, and the name is a plain bucket and key
 *      (source.ts). There is no field for the kind, the organisation or a
 *      limit;
 *   2. the object reader is configured, else 503 `not_configured` (it is, once
 *      the broker is told its account, see deps.ts);
 *   3. the bucket is an S3 data store, in status CONNECTED, of the
 *      organisation of the signed caller's integration. The lookup is made by
 *      that organisation, and every row it returns is checked again here. A
 *      bucket of another organisation and a bucket nobody registered get the
 *      same 403 `source_not_in_organisation`. A store behind a customer-account
 *      role has no read-only twin role and is refused with 422
 *      `cross_account_store`, after the organisation has been checked;
 *   4. the object is read through the read-only twin role of that data store
 *      (reader.ts), up to MAX_OBJECT_BYTES;
 *   5. the kind comes from the first bytes: workbook, PDF, PNG or JPEG;
 *   6. a workbook or a PDF goes to the parser Lambda, which holds no
 *      permission at all; an image, and a PDF of one page with no text layer,
 *      goes to Textract after one page of the integration's daily Textract
 *      pages is taken.
 *
 * Steps 1 to 3 touch nothing but the platform's own data store table. Nothing
 * in a document is run, and the answer is built from the parser's answer by
 * copying only the keys and types it is allowed to have.
 */
import {
  CapabilityError,
  type CapabilityContext,
  type CapabilityHandler,
} from "../broker";
import { DOCPARSE_CAPABILITY } from "./constants";
import { detectKind } from "./kind";
import {
  DOCPARSE_LIMITS,
  MAX_OBJECT_BYTES,
  PARSE_LIMITS,
  TEXTRACT_PAGES_PER_DAY,
} from "./limits";
import { parseS3Source } from "./source";

export { DOCPARSE_CAPABILITY, DOCPARSE_LIMITS };

/** A data store row, as much of it as the check needs. */
export interface DataStoreRef {
  dataStoreId: string;
  orgId: string;
  type: string;
  status: string;
  /** The bucket of its configuration, lower-case. */
  bucket: string;
  /** True when its configuration names a customer-account role. */
  crossAccount: boolean;
}

export interface ObjectRef {
  dataStoreId: string;
  bucket: string;
  key: string;
}

/** Reads an object through the read-only twin role of its data store. */
export interface ObjectReader {
  /** Throws a CapabilityError (404 `object_not_found`, 413 `object_too_large`, ...). */
  read(ref: ObjectRef, maxBytes: number): Promise<Buffer>;
}

/** What the broker takes from the account; replaced by fakes in tests. */
export interface DocparseDeps {
  /** Undefined until the broker is told its account (deps.ts): then every request is 503. */
  reader?: ObjectReader;
  /** The S3 data stores of one organisation that name a bucket. */
  findDataStores(orgId: string, bucket: string): Promise<DataStoreRef[]>;
  /** The answer of the parser Lambda, unchecked. */
  parse(kind: "xlsx" | "pdf", bytes: Buffer): Promise<unknown>;
  /** Takes one page of the integration's daily Textract pages; false when none is left. */
  takeOcrPage(
    integrationId: string,
    limit: number,
    nowMs: number,
  ): Promise<boolean>;
  /** The text Textract finds in one image or one single-page PDF. */
  ocr(bytes: Buffer): Promise<string>;
}

type Cell = string | number | boolean | null;
interface PdfPage {
  page: number;
  text: string;
}

const bad = (code = "invalid_request") => new CapabilityError(400, code);
const parseFailed = () => new CapabilityError(502, "parse_failed");

/** Refusal codes of the parser that are passed on, with their status. */
const PARSER_REFUSALS: Readonly<
  Record<string, { status: number; code: string }>
> = {
  too_many_sheets: { status: 422, code: "too_many_sheets" },
  too_many_rows: { status: 422, code: "too_many_rows" },
  too_many_columns: { status: 422, code: "too_many_columns" },
  too_many_pages: { status: 422, code: "too_many_pages" },
  output_too_large: { status: 422, code: "output_too_large" },
  archive_too_large: { status: 422, code: "archive_too_large" },
  unreadable: { status: 422, code: "unreadable" },
  too_large: { status: 413, code: "object_too_large" },
  timeout: { status: 504, code: "parse_timeout" },
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function refuseParserError(answer: Record<string, unknown>): never {
  const known =
    typeof answer.error === "string" &&
    Object.hasOwn(PARSER_REFUSALS, answer.error)
      ? PARSER_REFUSALS[answer.error]
      : undefined;
  if (!known) throw parseFailed();
  throw new CapabilityError(known.status, known.code);
}

function cleanCell(v: unknown): Cell {
  if (
    v === null ||
    typeof v === "string" ||
    typeof v === "boolean" ||
    (typeof v === "number" && Number.isFinite(v))
  ) {
    return v;
  }
  throw parseFailed();
}

function workbookAnswer(raw: unknown) {
  if (!isRecord(raw)) throw parseFailed();
  if ("error" in raw) refuseParserError(raw);
  if (
    raw.kind !== "xlsx" ||
    !Array.isArray(raw.sheets) ||
    !isCount(raw.rowCount)
  ) {
    throw parseFailed();
  }
  const sheets = raw.sheets.map((s: unknown) => {
    if (!isRecord(s) || typeof s.name !== "string" || !Array.isArray(s.rows)) {
      throw parseFailed();
    }
    const rows = s.rows.map((r: unknown) => {
      if (!Array.isArray(r)) throw parseFailed();
      return r.map(cleanCell);
    });
    return { name: s.name, rows };
  });
  return { kind: "xlsx" as const, sheets, rowCount: raw.rowCount };
}

function pdfAnswer(raw: unknown) {
  if (!isRecord(raw)) throw parseFailed();
  if ("error" in raw) refuseParserError(raw);
  if (
    raw.kind !== "pdf" ||
    !isCount(raw.pageCount) ||
    !Array.isArray(raw.pages) ||
    !Array.isArray(raw.pagesWithoutText) ||
    raw.pages.length !== raw.pageCount
  ) {
    throw parseFailed();
  }
  const pages: PdfPage[] = raw.pages.map((p: unknown) => {
    if (!isRecord(p) || !isCount(p.page) || typeof p.text !== "string") {
      throw parseFailed();
    }
    return { page: p.page, text: p.text };
  });
  const pagesWithoutText: number[] = raw.pagesWithoutText.map((n: unknown) => {
    if (!isCount(n)) throw parseFailed();
    return n;
  });
  return {
    kind: "pdf" as const,
    pageCount: raw.pageCount,
    pages,
    pagesWithoutText,
  };
}

/** One daily page, then Textract; the text is held to the output limit. */
async function ocrOnePage(
  ctx: CapabilityContext,
  deps: DocparseDeps,
  bytes: Buffer,
): Promise<string> {
  const taken = await deps.takeOcrPage(
    ctx.integrationId,
    TEXTRACT_PAGES_PER_DAY,
    Date.now(),
  );
  if (!taken) throw new CapabilityError(429, "textract_daily_cap");
  const text = await deps.ocr(bytes);
  if (text.length > PARSE_LIMITS.maxChars) {
    throw new CapabilityError(422, "output_too_large");
  }
  return text;
}

export function createDocparseHandler(deps: DocparseDeps): CapabilityHandler {
  return async (ctx: CapabilityContext, request) => {
    // 1. the shape of the request
    for (const key of Object.keys(request)) {
      if (key !== "source") throw bad();
    }
    const source = parseS3Source(request.source);

    // 2. the way to the data store roles
    const reader = deps.reader;
    if (!reader) throw new CapabilityError(503, "not_configured");

    // 3. the organisation of the bucket
    const rows = await deps.findDataStores(ctx.orgId, source.bucket);
    const stores = rows
      .filter(
        (r) =>
          r.orgId === ctx.orgId &&
          r.type === "S3" &&
          r.status === "CONNECTED" &&
          r.bucket === source.bucket,
      )
      .sort((a, b) => (a.dataStoreId < b.dataStoreId ? -1 : 1));
    if (stores.length === 0) {
      throw new CapabilityError(403, "source_not_in_organisation");
    }

    // A store in a customer account has no twin role in this one. Refused
    // after the organisation check, so it tells nobody about other
    // organisations; and also when any one of the stores that name the
    // bucket is such a store, never read through the other one.
    if (stores.some((s) => s.crossAccount !== false)) {
      throw new CapabilityError(422, "cross_account_store");
    }

    // 4. the object, through the read-only twin role of that data store
    const bytes = await reader.read(
      {
        dataStoreId: stores[0].dataStoreId,
        bucket: source.bucket,
        key: source.key,
      },
      MAX_OBJECT_BYTES,
    );
    if (bytes.length > MAX_OBJECT_BYTES) {
      throw new CapabilityError(413, "object_too_large");
    }
    if (bytes.length === 0) throw new CapabilityError(422, "empty_document");

    // 5. what it is, from its first bytes
    const kind = detectKind(bytes);
    if (kind === undefined) throw new CapabilityError(415, "unsupported_type");

    // 6. the parser, or Textract
    if (kind === "xlsx") {
      return workbookAnswer(await deps.parse("xlsx", bytes));
    }
    if (kind === "image") {
      const text = await ocrOnePage(ctx, deps, bytes);
      return {
        kind: "image",
        pageCount: 1,
        pages: [{ page: 1, text }],
        pagesWithoutText: text.trim() === "" ? [1] : [],
        ocr: true,
      };
    }
    const doc = pdfAnswer(await deps.parse("pdf", bytes));
    const scannedSinglePage =
      doc.pageCount === 1 && doc.pagesWithoutText.length === 1;
    if (!scannedSinglePage) return { ...doc, ocr: false };
    const text = await ocrOnePage(ctx, deps, bytes);
    return {
      kind: "pdf",
      pageCount: 1,
      pages: [{ page: 1, text }],
      pagesWithoutText: text.trim() === "" ? [1] : [],
      ocr: true,
    };
  };
}
