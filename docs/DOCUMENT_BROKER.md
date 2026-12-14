# Document broker (`cap-docparse`, CIT-787)

`citadel-cap-docparse-{env}` is a capability broker (see [AGENT_PERMISSIONS.md](AGENT_PERMISSIONS.md#capability-brokers)) that gives an agent the text or the values of one document: a PDF, a PNG or JPEG image, or an xlsx workbook. The agent names an object as `s3://bucket/key`. The object must be in an S3 data store of the organisation of the agent's integration.

**Status.** The checks, the parser, the Textract path, the caps, the CDK stack and the tests are built. **Reading the object is not wired**: the broker has no object reader, so every well-formed request is answered `503 not_configured` and nothing is read. See [What is not built](#what-is-not-built).

## Request and answer

The agent sends `{ "source": "s3://<bucket>/<key>" }` and nothing else. Any other key, including a kind, a region, an organisation or a limit, is refused with 400. The kind of the document comes from its first bytes, never from the name or the request.

| Document      | First bytes           | Answer                                                                                     |
| ------------- | --------------------- | ------------------------------------------------------------------------------------------ |
| xlsx workbook | `PK\x03\x04` (ZIP)    | `{ kind: "xlsx", sheets: [{ name, rows: [[cell...]...] }], rowCount }`                     |
| PDF           | `%PDF-`               | `{ kind: "pdf", pageCount, pages: [{ page, text }], pagesWithoutText: [page...], ocr }`    |
| PNG, JPEG     | PNG or JPEG signature | `{ kind: "image", pageCount: 1, pages: [{ page: 1, text }], pagesWithoutText, ocr: true }` |

A cell is a string, a number, a boolean or null; dates come back as ISO 8601 text. Anything else (TIFF, text, an executable) is refused with 415 `unsupported_type`.

## Checks, in order

Each step refuses before the next one runs. The caller learns a status and a short code.

1. **Request**: only `source`; the name is `s3://` plus a bucket of 3 to 63 lower-case letters, digits, hyphens and periods (not an IP address, no `..`) and a key of at most 1024 printable ASCII characters. A key with a percent escape, backslash, `?`, `#`, control character, empty segment, `.` or `..` segment, or a segment with leading or trailing space is refused (400 `invalid_source`). The text is checked as written.
2. **Reader**: with no object reader configured the answer is 503 `not_configured`.
3. **Organisation**: the bucket must be named by an S3 data store in status `CONNECTED` whose `orgId` is the organisation of the signed caller's integration. The lookup is a query on the `OrgIndex` of the data stores table by that organisation, and each row is checked again in the handler. A bucket of another organisation and a bucket nobody registered give the same 403 `source_not_in_organisation`.
4. **Read**: the object is read through the role of that data store (`citadel-ds-<id>`), at most 4 MiB. A larger object is 413 `object_too_large`; an empty one is 422 `empty_document`.
5. **Kind**: from the first bytes (above).
6. **Parse or OCR**: see below.

Steps 1 and 2 touch nothing. Step 3 reads only the platform's own data store table. The reader, the parser Lambda and Textract are reached only after step 3 has passed.

## Parse and OCR

- **xlsx and PDF text**: the broker invokes the parser Lambda `citadel-docparse-parser-{env}` (`arbiter/docparse/docparse_index.py`) with the bytes. It reads cached cell values (a formula is never computed, a macro is never loaded, external links are dropped), opens the XML through defusedxml, and refuses an archive of more than 1000 entries, more than 32 MiB uncompressed, an entry of over 1 MiB that compresses more than 200 times, or an encrypted entry. A PDF is read for its text layer.
- **Textract**: an image, and a PDF of one page that has no text layer, are sent to `textract:DetectDocumentText` as bytes, after one page of the integration's daily Textract pages is taken. A PDF of several pages is not sent to Textract, because the asynchronous Textract call reads the object with the broker's own role and the broker holds no S3 permission; the pages that have no text layer are listed in `pagesWithoutText`.

## Limits

| Limit                                                                           | Value                                     | When it is exceeded                         |
| ------------------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------- |
| Calls per integration                                                           | 20 a minute, 1000 a day                   | 429 `rate_limited`, `daily_cap` (framework) |
| Object size                                                                     | 4 MiB                                     | 413 `object_too_large`                      |
| Sheets                                                                          | 20                                        | 422 `too_many_sheets`                       |
| Rows (all sheets together; empty rows between data count, trailing ones do not) | 5000                                      | 422 `too_many_rows`                         |
| Columns                                                                         | 100                                       | 422 `too_many_columns`                      |
| PDF pages                                                                       | 25                                        | 422 `too_many_pages`                        |
| Text returned                                                                   | 500,000 characters; a cell is cut at 2000 | 422 `output_too_large`                      |
| Parser time                                                                     | 20 s (Lambda timeout 25 s)                | 504 `parse_timeout`                         |
| Textract pages per integration and UTC day                                      | 200                                       | 429 `textract_daily_cap`                    |
| Textract time                                                                   | 15 s                                      | 504 `ocr_timeout`                           |

A document over a limit is refused whole, not truncated (only the text of a single cell is cut). The limits the broker sends are lowered, never raised, by the hard limits in the parser; a test pins the two sets to the same figures. An archive that does not open is 422 `unreadable`; an answer of the parser that has the wrong shape is 502 `parse_failed`. Neither carries text from the document or from an exception.

## What the functions hold

| Function                        | Holds                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `citadel-docparse-parser-{env}` | Its own logs. No other grant, no environment settings, no function URL, no resource policy. Only the broker role may invoke it.                                                                                                                                                                                                                                                  |
| `citadel-cap-docparse-{env}`    | The framework's three DynamoDB grants (`Query` on `IntegrationIdIndex`, `UpdateItem` on the counters table, `PutItem` on the ledger table); `lambda:InvokeFunction` on the parser; `dynamodb:Query` on `OrgIndex` of the data stores table; `textract:DetectDocumentText` (the action has no resource-level permission, so its statement is on `*`). No S3, no `sts:AssumeRole`. |

`backend/test/cap-docparse-broker-stack.test.ts` reads these grants from the synthesised template.

## What is not built

The broker is meant to read the object through the `citadel-ds-<id>` role of the data store that names the bucket. That needs credentials for the role, and today no principal of the broker is allowed to get them: a `citadel-ds-*` role trusts only the principals PolicyManager named when it minted the role, and the broker role is not one of them. Which way to open it is undecided (a trust change on every data store role, which is an AWS write on existing roles; a read through the credential vender; or another path). Until it is decided, `defaultDocparseDeps()` has no reader, the handler answers 503 `not_configured`, and the broker role holds no S3 or STS grant. The reader is the one interface the decision fills in (`ObjectReader` in `backend/src/capabilities/docparse/handler.ts`).

## Limits to know

- The check of the bucket is the check of the organisation. A data store names a whole bucket, so any key of that bucket can be read by an integration of the organisation; the key checks only stop a name from meaning something other than what was written.
- A scanned PDF of several pages gets no OCR (see above). A TIFF is not read.
- Daily Textract pages are counted when the page is taken, before Textract answers; a failed Textract call keeps its page.
- The parser runs the pinned versions of `arbiter/layers/docparse/requirements.txt`; Dependabot watches that file.

## Operating it

Register an `AWS_LAMBDA` integration whose Lambda Function ARN names `citadel-cap-docparse-<environment>` (see [INTEGRATION_SETUP.md](INTEGRATION_SETUP.md)); the integration role of CIT-782 then lets its agents call the function URL. The integration needs no configuration keys for this broker. The URL is the stack output `CapDocparseCapDocparseBrokerUrl...` of the arbiter stack.

## Where the code is

| Path                                                                                                                                                                                        | Purpose                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `backend/src/capabilities/docparse/`                                                                                                                                                        | The capability: name parsing (`source.ts`), kind detection (`kind.ts`), limits (`limits.ts`), handler, and the clients (`deps.ts`) |
| `backend/src/lambda/cap-docparse-broker.ts`                                                                                                                                                 | Entry of the broker                                                                                                                |
| `backend/lib/docparse-capability.ts`                                                                                                                                                        | CDK: the parser, its layer and the broker                                                                                          |
| `arbiter/docparse/docparse_index.py`, `arbiter/layers/docparse/requirements.txt`                                                                                                            | The parser and its pinned libraries                                                                                                |
| `backend/src/capabilities/docparse/__tests__/`, `backend/src/lambda/__tests__/cap-docparse-broker.test.ts`, `backend/test/cap-docparse-broker-stack.test.ts`, `arbiter/docparse/__tests__/` | Tests                                                                                                                              |
