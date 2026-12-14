/**
 * limits.ts — every cap of the cap-docparse broker (CIT-787), in one place.
 * `PARSE_LIMITS` is sent to the parser Lambda with each request; the parser
 * (arbiter/docparse/docparse_index.py) lowers anything above its own hard
 * limits, which are the same figures, and a test pins the two together.
 */

/** Calls per integration: the framework applies both (broker.ts). */
export const DOCPARSE_LIMITS = { perMinute: 20, perDay: 1000 } as const;

/**
 * The largest object read. 4 MiB in base64 still fits the 6 MB payload of a
 * synchronous Lambda invoke, and is under the 10 MB Textract takes from bytes.
 */
export const MAX_OBJECT_BYTES = 4 * 1024 * 1024;

/** Workbook and PDF caps; refused above, never truncated. */
export const PARSE_LIMITS = {
  maxSheets: 20,
  maxRows: 5000,
  maxColumns: 100,
  maxPages: 25,
  maxChars: 500_000,
  timeoutSeconds: 20,
} as const;

/** Textract pages per integration and UTC day. One image or one PDF page is one page. */
export const TEXTRACT_PAGES_PER_DAY = 200;

/** Time cap on one Textract call. */
export const OCR_TIMEOUT_MS = 15_000;
