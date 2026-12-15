/**
 * kind.ts — what a document is, from its first bytes (CIT-787). The name of
 * the object and anything the agent says never decide it.
 */
export type DocumentKind = "xlsx" | "pdf" | "image";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const PDF = Buffer.from("%PDF-", "latin1");

const startsWith = (b: Buffer, magic: Buffer) =>
  b.length >= magic.length && b.subarray(0, magic.length).equals(magic);

/**
 * `xlsx` for a ZIP container (the parser refuses a ZIP that is not a
 * workbook), `pdf`, or `image` for PNG and JPEG, the formats Textract takes
 * from bytes here. Anything else is undefined.
 */
export function detectKind(bytes: Buffer): DocumentKind | undefined {
  if (startsWith(bytes, PDF)) return "pdf";
  if (startsWith(bytes, ZIP)) return "xlsx";
  if (startsWith(bytes, PNG) || startsWith(bytes, JPEG)) return "image";
  return undefined;
}
