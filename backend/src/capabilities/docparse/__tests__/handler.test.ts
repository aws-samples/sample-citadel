/**
 * handler.test.ts — CIT-787: the cap-docparse capability, behind fake
 * dependencies. Each refusal is shown to happen before the step after it:
 * before the organisation lookup, before the read of the object, before the
 * parser is invoked and before Textract is called.
 */
import { CapabilityError, type CapabilityContext } from "../../broker";
import {
  createDocparseHandler,
  DOCPARSE_CAPABILITY,
  DOCPARSE_LIMITS,
  type DataStoreRef,
  type DocparseDeps,
} from "../handler";
import {
  MAX_OBJECT_BYTES,
  PARSE_LIMITS,
  TEXTRACT_PAGES_PER_DAY,
} from "../limits";

const ORG_A = "org-a";
const ORG_B = "org-b";
const INT_A = "0b6f3c1e-8f0e-4a39-9d52-3c1f6a7b9d10";

const PDF = Buffer.from("%PDF-1.7\n1 0 obj\n");
const XLSX = Buffer.concat([Buffer.from("PK\x03\x04"), Buffer.alloc(32)]);
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(16),
]);
const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(16),
]);

function ds(
  dataStoreId: string,
  orgId: string,
  bucket: string,
  over: Partial<DataStoreRef> = {},
): DataStoreRef {
  return {
    dataStoreId,
    orgId,
    bucket,
    type: "S3",
    status: "CONNECTED",
    crossAccount: false,
    ...over,
  };
}

/** Every organisation's datastores; the fake filters by org like the real query. */
const TABLE: DataStoreRef[] = [
  ds("ds-a1", ORG_A, "citadel-acme-docs"),
  ds("ds-b1", ORG_B, "citadel-beta-docs"),
];

function ctx(orgId = ORG_A): CapabilityContext {
  return {
    capability: DOCPARSE_CAPABILITY,
    integrationId: INT_A,
    orgId,
    config: { lambdaArn: "x" },
    requestId: "req-1",
  };
}

const XLSX_ANSWER = {
  kind: "xlsx",
  sheets: [{ name: "Sales", rows: [["a", 1, true, null], []] }],
  rowCount: 2,
};
const PDF_ANSWER = (texts: string[]) => ({
  kind: "pdf",
  pageCount: texts.length,
  pages: texts.map((text, i) => ({ page: i + 1, text })),
  pagesWithoutText: texts.flatMap((t, i) => (t.trim() ? [] : [i + 1])),
});

interface Fakes {
  deps: DocparseDeps;
  read: jest.Mock;
  find: jest.Mock;
  parse: jest.Mock;
  take: jest.Mock;
  ocr: jest.Mock;
}

function fakes(
  opts: {
    bytes?: Buffer | Error;
    table?: DataStoreRef[];
    parsed?: unknown;
    slot?: boolean;
    ocrText?: string | Error;
    reader?: boolean;
  } = {},
): Fakes {
  const read = jest.fn(async () => {
    if (opts.bytes instanceof Error) throw opts.bytes;
    return opts.bytes ?? PDF;
  });
  const find = jest.fn(async (orgId: string, bucket: string) =>
    (opts.table ?? TABLE).filter(
      (r) => r.orgId === orgId && r.bucket === bucket,
    ),
  );
  const parse = jest.fn(async () => opts.parsed ?? PDF_ANSWER(["hello"]));
  const take = jest.fn(async () => opts.slot ?? true);
  const ocr = jest.fn(async () => {
    if (opts.ocrText instanceof Error) throw opts.ocrText;
    return opts.ocrText ?? "scanned text";
  });
  return {
    deps: {
      reader: opts.reader === false ? undefined : { read },
      findDataStores: find,
      parse,
      takeOcrPage: take,
      ocr,
    },
    read,
    find,
    parse,
    take,
    ocr,
  };
}

const SOURCE = "s3://citadel-acme-docs/in/report.pdf";

async function call(
  f: Fakes,
  request: Record<string, unknown>,
  context: CapabilityContext = ctx(),
) {
  return createDocparseHandler(f.deps)(context, request);
}

async function refusal(
  f: Fakes,
  request: Record<string, unknown>,
  context?: CapabilityContext,
) {
  try {
    await call(f, request, context);
  } catch (err) {
    if (err instanceof CapabilityError) {
      return { status: err.status, code: err.code };
    }
    throw err;
  }
  throw new Error("expected a CapabilityError");
}

function nothingWentOut(f: Fakes) {
  expect(f.find).not.toHaveBeenCalled();
  expect(f.read).not.toHaveBeenCalled();
  expect(f.parse).not.toHaveBeenCalled();
  expect(f.take).not.toHaveBeenCalled();
  expect(f.ocr).not.toHaveBeenCalled();
}

describe("the broker's definition", () => {
  test("the capability is named docparse and its caps are per integration", () => {
    expect(DOCPARSE_CAPABILITY).toBe("docparse");
    expect(DOCPARSE_LIMITS).toEqual({ perMinute: 20, perDay: 1000 });
  });

  test("the size, parse and Textract limits are the ones documented", () => {
    expect(MAX_OBJECT_BYTES).toBe(4 * 1024 * 1024);
    expect(PARSE_LIMITS).toEqual({
      maxSheets: 20,
      maxRows: 5000,
      maxColumns: 100,
      maxPages: 25,
      maxChars: 500_000,
      timeoutSeconds: 20,
    });
    expect(TEXTRACT_PAGES_PER_DAY).toBe(200);
  });
});

describe("the request is checked before anything is looked up", () => {
  test.each([
    ["no source", {}],
    ["a source that is not a string", { source: 5 }],
    ["a url", { source: "https://citadel-acme-docs/x.pdf" }],
    ["a dot-dot key", { source: "s3://citadel-acme-docs/../x.pdf" }],
    ["an unknown key beside the source", { source: SOURCE, bucket: "other" }],
    ["a kind chosen by the agent", { source: SOURCE, kind: "xlsx" }],
    ["an organisation named by the agent", { source: SOURCE, orgId: ORG_B }],
  ])("%s is refused with nothing looked up", async (_name, request) => {
    const f = fakes();
    const r = await refusal(f, request);
    expect(r.status).toBe(400);
    expect(["invalid_request", "invalid_source"]).toContain(r.code);
    nothingWentOut(f);
  });

  test("a well-formed name with no reader configured is answered not_configured before any lookup", async () => {
    const f = fakes({ reader: false });
    expect(await refusal(f, { source: SOURCE })).toEqual({
      status: 503,
      code: "not_configured",
    });
    nothingWentOut(f);
  });
});

describe("the object must belong to the caller's organisation", () => {
  test("a bucket of another organisation is refused and nothing is read", async () => {
    const f = fakes();
    const r = await refusal(f, { source: "s3://citadel-beta-docs/in/x.pdf" });
    expect(r).toEqual({ status: 403, code: "source_not_in_organisation" });
    expect(f.find).toHaveBeenCalledWith(ORG_A, "citadel-beta-docs");
    expect(f.read).not.toHaveBeenCalled();
    expect(f.parse).not.toHaveBeenCalled();
    expect(f.ocr).not.toHaveBeenCalled();
  });

  test("a bucket nobody has registered gets the same answer, so the answer tells nothing", async () => {
    const f = fakes();
    const other = await refusal(f, { source: "s3://citadel-beta-docs/x.pdf" });
    const none = await refusal(f, { source: "s3://citadel-nobody/x.pdf" });
    expect(none).toEqual(other);
  });

  test("the organisation is the integration's, whatever the request says", async () => {
    const f = fakes();
    await refusal(f, { source: "s3://citadel-acme-docs/x.pdf" }, ctx(ORG_B));
    expect(f.find).toHaveBeenCalledWith(ORG_B, "citadel-acme-docs");
    expect(f.read).not.toHaveBeenCalled();
  });

  test.each([
    ["a datastore row of another organisation", { orgId: ORG_B }],
    ["a datastore that is not S3", { type: "DYNAMODB" }],
    ["a datastore that is not connected", { status: "CREATED" }],
    ["a datastore of another bucket", { bucket: "citadel-else" }],
  ])(
    "%s is never trusted even if the lookup returns it",
    async (_name, over) => {
      const f = fakes();
      f.find.mockResolvedValue([ds("ds-x", ORG_A, "citadel-acme-docs", over)]);
      expect(await refusal(f, { source: SOURCE })).toEqual({
        status: 403,
        code: "source_not_in_organisation",
      });
      expect(f.read).not.toHaveBeenCalled();
    },
  );

  test("the object is read through the datastore that names the bucket, with the exact key and the size cap", async () => {
    const f = fakes();
    await call(f, { source: SOURCE });
    expect(f.read).toHaveBeenCalledTimes(1);
    expect(f.read).toHaveBeenCalledWith(
      {
        dataStoreId: "ds-a1",
        bucket: "citadel-acme-docs",
        key: "in/report.pdf",
      },
      MAX_OBJECT_BYTES,
    );
  });

  test("a store with a customer-account role is refused before the read: its twin role does not exist", async () => {
    const f = fakes({
      table: [ds("ds-c1", ORG_A, "citadel-acme-docs", { crossAccount: true })],
    });
    expect(await refusal(f, { source: SOURCE })).toEqual({
      status: 422,
      code: "cross_account_store",
    });
    expect(f.read).not.toHaveBeenCalled();
    expect(f.parse).not.toHaveBeenCalled();
    expect(f.ocr).not.toHaveBeenCalled();
  });

  test("a customer-account store of another organisation gets the organisation refusal, even if the lookup returns it, so the answer tells nothing", async () => {
    const f = fakes();
    f.find.mockResolvedValue([
      ds("ds-c2", ORG_B, "citadel-beta-docs", { crossAccount: true }),
    ]);
    expect(
      await refusal(f, { source: "s3://citadel-beta-docs/x.pdf" }),
    ).toEqual({ status: 403, code: "source_not_in_organisation" });
    expect(f.read).not.toHaveBeenCalled();
  });

  test("when one of two stores that name the bucket is a customer-account store the request is refused, never read through the other", async () => {
    const f = fakes({
      table: [
        ds("ds-a1", ORG_A, "citadel-acme-docs"),
        ds("ds-a2", ORG_A, "citadel-acme-docs", { crossAccount: true }),
      ],
    });
    expect(await refusal(f, { source: SOURCE })).toEqual({
      status: 422,
      code: "cross_account_store",
    });
    expect(f.read).not.toHaveBeenCalled();
  });

  test("when two datastores of the organisation name the bucket the smaller id is used", async () => {
    const f = fakes({
      table: [
        ds("ds-z9", ORG_A, "citadel-acme-docs"),
        ds("ds-a1", ORG_A, "citadel-acme-docs"),
      ],
    });
    await call(f, { source: SOURCE });
    expect(f.read.mock.calls[0][0].dataStoreId).toBe("ds-a1");
  });
});

describe("the object itself", () => {
  test("an object over the size cap is refused before it is parsed", async () => {
    const f = fakes({ bytes: Buffer.alloc(MAX_OBJECT_BYTES + 1, 1) });
    expect(await refusal(f, { source: SOURCE })).toEqual({
      status: 413,
      code: "object_too_large",
    });
    expect(f.parse).not.toHaveBeenCalled();
    expect(f.take).not.toHaveBeenCalled();
    expect(f.ocr).not.toHaveBeenCalled();
  });

  test("a refusal of the reader (too large, not found) is passed on as it is", async () => {
    const f = fakes({ bytes: new CapabilityError(413, "object_too_large") });
    expect(await refusal(f, { source: SOURCE })).toEqual({
      status: 413,
      code: "object_too_large",
    });
    const g = fakes({ bytes: new CapabilityError(404, "object_not_found") });
    expect(await refusal(g, { source: SOURCE })).toEqual({
      status: 404,
      code: "object_not_found",
    });
  });

  test("an empty object is refused", async () => {
    const f = fakes({ bytes: Buffer.alloc(0) });
    expect(await refusal(f, { source: SOURCE })).toEqual({
      status: 422,
      code: "empty_document",
    });
  });

  test.each([
    ["plain text", Buffer.from("hello world, this is text")],
    ["a tiff", Buffer.from([0x49, 0x49, 0x2a, 0x00, 1, 2, 3, 4])],
    ["an executable", Buffer.from("MZ\x90\x00\x03")],
    ["a pdf that is not at the start", Buffer.from("junk%PDF-1.7")],
  ])(
    "%s is refused as an unsupported type with no parser or Textract call",
    async (_name, bytes) => {
      const f = fakes({ bytes });
      expect(await refusal(f, { source: SOURCE })).toEqual({
        status: 415,
        code: "unsupported_type",
      });
      expect(f.parse).not.toHaveBeenCalled();
      expect(f.take).not.toHaveBeenCalled();
      expect(f.ocr).not.toHaveBeenCalled();
    },
  );

  test("the file name never decides the kind: a pdf named .xlsx is read as a pdf", async () => {
    const f = fakes({ bytes: PDF });
    await call(f, { source: "s3://citadel-acme-docs/in/report.xlsx" });
    expect(f.parse.mock.calls[0][0]).toBe("pdf");
  });
});

describe("a workbook", () => {
  test("is parsed with the documented limits and returned as values", async () => {
    const f = fakes({ bytes: XLSX, parsed: XLSX_ANSWER });
    const out = await call(f, { source: "s3://citadel-acme-docs/in/q1.xlsx" });
    expect(f.parse).toHaveBeenCalledWith("xlsx", XLSX);
    expect(out).toEqual(XLSX_ANSWER);
    expect(f.take).not.toHaveBeenCalled();
    expect(f.ocr).not.toHaveBeenCalled();
  });

  test.each([
    ["too_many_sheets", 422, "too_many_sheets"],
    ["too_many_rows", 422, "too_many_rows"],
    ["too_many_columns", 422, "too_many_columns"],
    ["output_too_large", 422, "output_too_large"],
    ["archive_too_large", 422, "archive_too_large"],
    ["unreadable", 422, "unreadable"],
    ["too_large", 413, "object_too_large"],
    ["timeout", 504, "parse_timeout"],
  ])(
    "a parser refusal %s is answered %i as %s",
    async (error, status, code) => {
      const f = fakes({ bytes: XLSX, parsed: { error } });
      expect(await refusal(f, { source: SOURCE })).toEqual({ status, code });
    },
  );

  test.each([
    ["an unknown refusal code", { error: "disk on fire" }],
    ["no object", null],
    ["a string", "ok"],
    ["a wrong kind", { ...XLSX_ANSWER, kind: "pdf" }],
    ["sheets that are not a list", { ...XLSX_ANSWER, sheets: "x" }],
    ["a sheet without a name", { ...XLSX_ANSWER, sheets: [{ rows: [] }] }],
    [
      "a row that is not a list",
      { ...XLSX_ANSWER, sheets: [{ name: "s", rows: ["x"] }] },
    ],
    [
      "a cell that is an object",
      { ...XLSX_ANSWER, sheets: [{ name: "s", rows: [[{ a: 1 }]] }] },
    ],
    ["a row count that is not a number", { ...XLSX_ANSWER, rowCount: "2" }],
  ])(
    "an answer of the parser with %s is refused as parse_failed",
    async (_name, parsed) => {
      const f = fakes({ bytes: XLSX, parsed });
      expect(await refusal(f, { source: SOURCE })).toEqual({
        status: 502,
        code: "parse_failed",
      });
    },
  );

  test("keys the parser added are not passed on", async () => {
    const f = fakes({
      bytes: XLSX,
      parsed: {
        ...XLSX_ANSWER,
        debug: "trace",
        sheets: [{ name: "s", rows: [], extra: 1 }],
      },
    });
    const out = (await call(f, { source: SOURCE })) as Record<string, unknown>;
    expect(Object.keys(out).sort()).toEqual(["kind", "rowCount", "sheets"]);
    expect(Object.keys((out.sheets as object[])[0]).sort()).toEqual([
      "name",
      "rows",
    ]);
  });
});

describe("a pdf", () => {
  test("with a text layer is returned from the parser and Textract is not called", async () => {
    const f = fakes({ bytes: PDF, parsed: PDF_ANSWER(["one", "two"]) });
    const out = await call(f, { source: SOURCE });
    expect(f.parse).toHaveBeenCalledWith("pdf", PDF);
    expect(out).toEqual({ ...PDF_ANSWER(["one", "two"]), ocr: false });
    expect(f.take).not.toHaveBeenCalled();
    expect(f.ocr).not.toHaveBeenCalled();
  });

  test("of one page with no text layer is read by Textract, after one daily page is taken", async () => {
    const order: string[] = [];
    const f = fakes({ bytes: PDF, parsed: PDF_ANSWER([""]) });
    f.take.mockImplementation(async () => {
      order.push("take");
      return true;
    });
    f.ocr.mockImplementation(async () => {
      order.push("ocr");
      return "scanned text";
    });
    const out = await call(f, { source: SOURCE });
    expect(order).toEqual(["take", "ocr"]);
    expect(f.take).toHaveBeenCalledWith(
      INT_A,
      TEXTRACT_PAGES_PER_DAY,
      expect.any(Number),
    );
    expect(f.ocr).toHaveBeenCalledWith(PDF);
    expect(out).toEqual({
      kind: "pdf",
      pageCount: 1,
      pages: [{ page: 1, text: "scanned text" }],
      pagesWithoutText: [],
      ocr: true,
    });
  });

  test("of one page with no text layer is refused when the daily Textract pages are used up, and Textract is not called", async () => {
    const f = fakes({ bytes: PDF, parsed: PDF_ANSWER([""]), slot: false });
    expect(await refusal(f, { source: SOURCE })).toEqual({
      status: 429,
      code: "textract_daily_cap",
    });
    expect(f.ocr).not.toHaveBeenCalled();
  });

  test("of several pages, some without text, lists them and does not call Textract", async () => {
    const f = fakes({ bytes: PDF, parsed: PDF_ANSWER(["a", "", "c"]) });
    const out = (await call(f, { source: SOURCE })) as Record<string, unknown>;
    expect(out.pagesWithoutText).toEqual([2]);
    expect(out.ocr).toBe(false);
    expect(f.take).not.toHaveBeenCalled();
    expect(f.ocr).not.toHaveBeenCalled();
  });

  test("of several pages, none with text, is not sent to Textract either", async () => {
    const f = fakes({ bytes: PDF, parsed: PDF_ANSWER(["", ""]) });
    const out = (await call(f, { source: SOURCE })) as Record<string, unknown>;
    expect(out.pagesWithoutText).toEqual([1, 2]);
    expect(f.ocr).not.toHaveBeenCalled();
  });

  test.each([
    ["too_many_pages", 422],
    ["output_too_large", 422],
    ["unreadable", 422],
  ])("a parser refusal %s is answered %i", async (code, status) => {
    const f = fakes({ bytes: PDF, parsed: { error: code } });
    expect(await refusal(f, { source: SOURCE })).toEqual({ status, code });
    expect(f.take).not.toHaveBeenCalled();
    expect(f.ocr).not.toHaveBeenCalled();
  });

  test("an answer whose page count disagrees with its pages is refused", async () => {
    const bad = { ...PDF_ANSWER(["a"]), pageCount: 5 };
    const f = fakes({ bytes: PDF, parsed: bad });
    expect(await refusal(f, { source: SOURCE })).toEqual({
      status: 502,
      code: "parse_failed",
    });
  });
});

describe("an image", () => {
  test.each([
    ["png", PNG],
    ["jpeg", JPEG],
  ])(
    "%s is read by Textract after one daily page is taken, and the parser is not invoked",
    async (_name, bytes) => {
      const f = fakes({ bytes, ocrText: "line one\nline two" });
      const out = await call(f, { source: "s3://citadel-acme-docs/scan.img" });
      expect(f.parse).not.toHaveBeenCalled();
      expect(f.take).toHaveBeenCalledWith(
        INT_A,
        TEXTRACT_PAGES_PER_DAY,
        expect.any(Number),
      );
      expect(f.ocr).toHaveBeenCalledWith(bytes);
      expect(out).toEqual({
        kind: "image",
        pageCount: 1,
        pages: [{ page: 1, text: "line one\nline two" }],
        pagesWithoutText: [],
        ocr: true,
      });
    },
  );

  test("with no text found says so", async () => {
    const f = fakes({ bytes: PNG, ocrText: "" });
    const out = (await call(f, { source: SOURCE })) as Record<string, unknown>;
    expect(out.pagesWithoutText).toEqual([1]);
  });

  test("is refused when the daily Textract pages are used up, and Textract is not called", async () => {
    const f = fakes({ bytes: PNG, slot: false });
    expect(await refusal(f, { source: SOURCE })).toEqual({
      status: 429,
      code: "textract_daily_cap",
    });
    expect(f.ocr).not.toHaveBeenCalled();
  });

  test("with more text than the output limit is refused", async () => {
    const f = fakes({
      bytes: PNG,
      ocrText: "x".repeat(PARSE_LIMITS.maxChars + 1),
    });
    expect(await refusal(f, { source: SOURCE })).toEqual({
      status: 422,
      code: "output_too_large",
    });
  });

  test("a failure of Textract passes on its own short code", async () => {
    const f = fakes({
      bytes: PNG,
      ocrText: new CapabilityError(422, "unsupported_document"),
    });
    expect(await refusal(f, { source: SOURCE })).toEqual({
      status: 422,
      code: "unsupported_document",
    });
  });
});
