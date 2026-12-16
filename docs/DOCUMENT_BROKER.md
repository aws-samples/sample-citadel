# Document broker (`cap-docparse`, CIT-787)

`citadel-cap-docparse-{env}` is a capability broker (see [AGENT_PERMISSIONS.md](AGENT_PERMISSIONS.md#capability-brokers)) that gives an agent the text or the values of one document: a PDF, a PNG or JPEG image, or an xlsx workbook. The agent names an object as `s3://bucket/key`. The object must be in an S3 data store of the organisation of the agent's integration.

**Status.** Built: the checks, the parser, the Textract path, the caps, the CDK stack, the object reader and the read-only twin role it reads through. Not run against a live account: the twin roles of existing data stores are made by an operator script after deploy (see [How the object is read](#how-the-object-is-read) and [Deploying it](#deploying-it)). Until a store has its twin, a request for its bucket is answered `503 reader_unavailable` and nothing is read.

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
2. **Reader**: with no object reader configured (the broker has no `DOCPARSE_ACCOUNT_ID`) the answer is 503 `not_configured`.
3. **Organisation**: the bucket must be named by an S3 data store in status `CONNECTED` whose `orgId` is the organisation of the signed caller's integration. The lookup is a query on the `OrgIndex` of the data stores table by that organisation, and each row is checked again in the handler. A bucket of another organisation and a bucket nobody registered give the same 403 `source_not_in_organisation`. After that check, a store whose config names a customer-account role (`crossAccountRoleArn`) is refused with 422 `cross_account_store`: it has no twin role (below). The same refusal applies when any one of two stores that name the bucket is such a store.
4. **Read**: the object is read through the read-only twin role of that data store (`citadel-ds-ro-<id>`), narrowed to the one key, at most 4 MiB. A larger object is 413 `object_too_large`; an empty one is 422 `empty_document`; a missing key is 404 `object_not_found`; a store with no usable twin role is 503 `reader_unavailable`.
5. **Kind**: from the first bytes (above).
6. **Parse or OCR**: see below.

Steps 1 and 2 touch nothing. Step 3 reads only the platform's own data store table. The reader, the parser Lambda and Textract are reached only after step 3 has passed.

## Parse and OCR

- **xlsx and PDF text**: the broker invokes the parser Lambda `citadel-docparse-parser-{env}` (`arbiter/docparse/docparse_index.py`) with the bytes. It reads cached cell values (a formula is never computed, a macro is never loaded, external links are dropped), opens the XML through defusedxml, and refuses an archive of more than 1000 entries, more than 32 MiB uncompressed, an entry of over 1 MiB that compresses more than 200 times, or an encrypted entry. A PDF is read for its text layer.
- **Textract**: an image, and a PDF of one page that has no text layer, are sent to `textract:DetectDocumentText` as bytes, after one page of the integration's daily Textract pages is taken. A PDF of several pages is not sent to Textract, because the asynchronous Textract call reads the object with the broker's own role and the broker holds no S3 permission; the pages that have no text layer are listed in `pagesWithoutText`.

## Limits

| Limit                                                                           | Value                                     | When it is exceeded                         |
| ------------------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------- |
| Calls per integration (one agent: half of this, 10 a minute and 500 a day, CIT-826) | 20 a minute, 1000 a day                | 429 `rate_limited`, `daily_cap` (framework) |
| Object size                                                                     | 4 MiB                                     | 413 `object_too_large`                      |
| Sheets                                                                          | 20                                        | 422 `too_many_sheets`                       |
| Rows (all sheets together; empty rows between data count, trailing ones do not) | 5000                                      | 422 `too_many_rows`                         |
| Columns                                                                         | 100                                       | 422 `too_many_columns`                      |
| PDF pages                                                                       | 25                                        | 422 `too_many_pages`                        |
| Text returned                                                                   | 500,000 characters; a cell is cut at 2000 | 422 `output_too_large`                      |
| Parser time                                                                     | 20 s (Lambda timeout 25 s)                | 504 `parse_timeout`                         |
| Textract pages per integration and UTC day (not divided by agent)               | 200                                       | 429 `textract_daily_cap`                    |
| Textract time                                                                   | 15 s                                      | 504 `ocr_timeout`                           |

A document over a limit is refused whole, not truncated (only the text of a single cell is cut). The limits the broker sends are lowered, never raised, by the hard limits in the parser; a test pins the two sets to the same figures. An archive that does not open is 422 `unreadable`; an answer of the parser that has the wrong shape is 502 `parse_failed`. Neither carries text from the document or from an exception.

## What the functions hold

| Function                        | Holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `citadel-docparse-parser-{env}` | Its own logs. No other grant, no environment settings, no function URL, no resource policy. Only the broker role may invoke it.                                                                                                                                                                                                                                                                                                                                        |
| `citadel-cap-docparse-{env}`    | The framework's three DynamoDB grants (`Query` on `IntegrationIdIndex`, `UpdateItem` on the counters table, `PutItem` on the ledger table); `lambda:InvokeFunction` on the parser; `dynamodb:Query` on `OrgIndex` of the data stores table; `textract:DetectDocumentText` (the action has no resource-level permission, so its statement is on `*`); `sts:AssumeRole` on `role/citadel-ds-ro-*` (the read-only twin roles, nothing else). No S3 permission of its own. |

`backend/test/cap-docparse-broker-stack.test.ts` reads these grants from the synthesised template.

## How the object is read

The broker holds no S3 permission. It reads an object with a session of the **read-only twin role** of the data store that names the bucket.

| Property            | Value                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Name                | `citadel-ds-ro-<dataStoreId>` (PolicyManager resource id `ro-<dataStoreId>`, scope `datastore`). It sits in the `citadel-ds-` family, so the datastore permissions boundary and the data store resolver's existing IAM grants cover it.                                                                                                                                 |
| Policy              | one statement: `s3:GetObject` on `arn:aws:s3:::<bucket>/*`. No list, no write, no bucket-level action.                                                                                                                                                                                                                                                                  |
| Trust               | the data store resolver's role (the creator) and the cap-docparse broker role, by ARN. Trust cannot see the caller's organisation, so any twin of the account can be assumed by the broker; the organisation check is the broker's code (check 3).                                                                                                                      |
| Boundary and tags   | the datastore permissions boundary; the usual `ManagedBy`, `ResourceId`, `Scope`, `citadel:org`, `citadel:datastore`, the store's tags and `citadel:read-twin=true` (set last, so a tenant tag of that name cannot change it).                                                                                                                                          |
| Who makes it        | the data store resolver, for an S3 store with a plain bucket name and no `crossAccountRoleArn`: after a create and after a connect, and again when an update changes the bucket. `deleteDataStore` deletes it with the store. A disconnect leaves it; the broker serves only a `CONNECTED` store.                                                                       |
| When it is not made | the SSM parameter `/citadel/docparse-broker-role-<env>` (written by the arbiter stack) does not exist yet or does not hold a role of this account; or the store is not S3, or is behind a customer-account role. Making or changing a twin never fails the store operation: the failure is logged with the store id, and the store simply cannot be read by the broker. |

For each read the reader (`backend/src/capabilities/docparse/reader.ts`) calls `sts:AssumeRole` on the twin of the data store the handler chose, for 15 minutes, with a session policy that allows `s3:GetObject` on `arn:aws:s3:::<bucket>/<key>` and nothing else. A `*`, `?` or `$` in the key is written as IAM's literal (`${*}`, `${?}`, `${$}`), and a policy over the STS limit of 2048 characters is refused before any call. No credential is kept between reads. The organisation and the data store id come from the signed caller's integration and the broker's own query (check 3), never from the request. Every refusal of checks 1 to 3 happens before any STS or S3 call.

S3 answers `AccessDenied`, not `NoSuchKey`, for a key that does not exist when the caller has no `s3:ListBucket`; the reader maps both to 404 `object_not_found`. Any other failure of STS or S3 is a short code (`reader_unavailable`, `read_failed`) without text of the error.

## Deploying it

Nothing here changes an existing role. The order, per environment:

1. Deploy the backend stack (the resolver gets `DOCPARSE_BROKER_ROLE_PARAM` and read access to that one parameter) and the arbiter stack (the broker gets `DOCPARSE_ACCOUNT_ID` and `sts:AssumeRole` on `citadel-ds-ro-*`, and writes its role ARN to `/citadel/docparse-broker-role-<env>`). Stores created or connected after both are deployed get a twin by themselves.
2. For stores that already exist, run `backend/scripts/backfill-datastore-read-twins.ts`. It is a dry run unless `--apply` is given. It creates the missing twins (with `--resolver-role-arn` and `--broker-role-arn`, so that the operator is not put in a trust policy), writes the policy again when a twin names another bucket, only reports a twin whose trust differs, and only lists twins that have no connected S3 store. It never deletes. Run it as a dry run, then with `--data-store-id <id> --apply` on one store, read one test object through the broker, then run it for all. A second run changes nothing.
3. To undo: delete the twin roles (the script's output lists the names it created); the broker answers 503 `reader_unavailable` for those stores and nothing else changes.

## Limits to know

- A bucket with SSE-KMS is not readable: the twin has no KMS permission.
- A store behind a customer-account role is refused (422 `cross_account_store`).
- A twin trusts the broker role by ARN. If the broker role is replaced, the trust of each twin names a role that no longer exists; recreate the twins (delete them and run the script).
- The twin of a store follows `updateDataStore` and connect. A bucket that was changed some other way leaves a twin that names the old one; the session policy and the role policy then do not overlap and the read fails closed (404). Run the script to correct the policy.
- The check of the bucket is the check of the organisation. A data store names a whole bucket, so any key of that bucket can be read by an integration of the organisation; the key checks only stop a name from meaning something other than what was written.
- The broker role may assume every twin role of the account. The organisation check and the one-object session policy are code in the broker, so a compromised broker (code running as its role) could read any object of any bucket that has a twin, in any organisation; this is RR-21 in [RISK_REGISTER.md](RISK_REGISTER.md).
- A scanned PDF of several pages gets no OCR (see above). A TIFF is not read.
- Daily Textract pages are counted when the page is taken, before Textract answers; a failed Textract call keeps its page.
- The parser runs the pinned versions of `arbiter/layers/docparse/requirements.txt`; Dependabot watches that file.

## Operating it

Register an `AWS_LAMBDA` integration whose Lambda Function ARN names `citadel-cap-docparse-<environment>` (see [INTEGRATION_SETUP.md](INTEGRATION_SETUP.md)); an agent that declares that integration in its `requiredPermissions.integrations` (tick it in the Integrations group of the agent's Details tab, or in the Create Worker wizard; see [AGENT_PERMISSIONS.md](AGENT_PERMISSIONS.md#calling-a-broker-from-agent-code-cit-784-cit-826)) then calls the broker with `call_capability("docparse", {"source": "s3://<bucket>/<key>"})` from `common.capabilities` (CIT-826): the credential vender adds the function URL to the agent's session, and the broker authorises the call by the agent's own record (see [AGENT_PERMISSIONS.md](AGENT_PERMISSIONS.md#calling-a-broker-from-agent-code-cit-784-cit-826)). The integration needs no configuration keys for this broker. The URL is the stack output `CapDocparseCapDocparseBrokerUrl...` of the arbiter stack.

## Where the code is

| Path                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Purpose                                                                                                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `backend/src/capabilities/docparse/`                                                                                                                                                                                                                                                                                                                                                                                                                     | The capability: name parsing (`source.ts`), kind detection (`kind.ts`), limits (`limits.ts`), handler, the object reader (`reader.ts`) and the clients (`deps.ts`) |
| `backend/src/lambda/cap-docparse-broker.ts`                                                                                                                                                                                                                                                                                                                                                                                                              | Entry of the broker                                                                                                                                                |
| `backend/lib/docparse-capability.ts`                                                                                                                                                                                                                                                                                                                                                                                                                     | CDK: the parser, its layer and the broker                                                                                                                          |
| `backend/src/utils/ds-read-twin.ts`, `backend/scripts/backfill-datastore-read-twins.ts`, `backend/src/lambda/datastore-resolver.ts`                                                                                                                                                                                                                                                                                                                      | The twin role: names, policy and rule (`ds-read-twin.ts`); the backfill script; the resolver keeps the twin with its store                                         |
| `arbiter/docparse/docparse_index.py`, `arbiter/layers/docparse/requirements.txt`                                                                                                                                                                                                                                                                                                                                                                         | The parser and its pinned libraries                                                                                                                                |
| `backend/src/capabilities/docparse/__tests__/`, `backend/src/lambda/__tests__/cap-docparse-broker.test.ts`, `backend/src/lambda/__tests__/datastore-resolver-read-twin.test.ts`, `backend/src/utils/__tests__/ds-read-twin.test.ts`, `backend/scripts/__tests__/backfill-datastore-read-twins.test.ts`, `backend/test/cap-docparse-broker-stack.test.ts`, `backend/test/backend-stack-datastore-read-twin-grants.test.ts`, `arbiter/docparse/__tests__/` | Tests                                                                                                                                                              |
