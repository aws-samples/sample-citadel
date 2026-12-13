"""Document parser Lambda of the cap-docparse broker (CIT-787).

A pure function of bytes. The broker (backend/src/capabilities/docparse) has
already decided who may read which object and has read it; this function gets
the bytes, the kind (`xlsx` or `pdf`) and the limits, and returns text and
values. It holds no AWS permission beyond writing its own logs, reads no
object, opens no connection and has no environment settings.

Nothing in a document is run:

* a workbook is opened read-only with cached values (`data_only`), so a
  formula is never computed and its text is never returned; macros are not
  loaded (`keep_vba` stays off) and external links are dropped;
* the workbook XML is parsed through defusedxml (entity expansion and external
  entities off); the module refuses to load without it;
* a PDF is read for its text layer only.

Every limit is checked before the work it guards, and every refusal is a short
code: `{"error": "<code>"}`. The handler never raises and never returns the
text of an exception, because a library message can quote document content.
The limits in the request can only lower the hard limits below, never raise
them.
"""
import base64
import binascii
import datetime
import io
import math
import time
import zipfile

import openpyxl
import pdfplumber
from openpyxl.xml import DEFUSEDXML

# openpyxl imports defusedxml itself when it is installed; refuse to load without it.
if not DEFUSEDXML:  # pragma: no cover - the layer always ships defusedxml
    raise ImportError("openpyxl is not using defusedxml")

KINDS = ("xlsx", "pdf")

# Decoded document size: the broker caps its reads at the same figure, and a
# 4 MiB document in base64 still fits the 6 MB synchronous invoke payload.
MAX_INPUT_BYTES = 4 * 1024 * 1024
# Archive guards, applied before openpyxl sees the file.
MAX_ARCHIVE_ENTRIES = 1000
MAX_UNCOMPRESSED_BYTES = 32 * 1024 * 1024
MAX_COMPRESSION_RATIO = 200
RATIO_CHECK_MIN_BYTES = 1024 * 1024
# Rows looked at, empty or not: a sheet that claims a huge used range is read
# up to here and then refused.
MAX_SCANNED_ROWS = 100_000
MAX_CELL_CHARS = 2000

HARD_LIMITS = {
    "maxSheets": 20,
    "maxRows": 5000,
    "maxColumns": 100,
    "maxPages": 25,
    "maxChars": 500_000,
    "timeoutSeconds": 20,
}


class _Refusal(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def _now():
    return time.monotonic()


def _effective_limits(raw):
    """The request's limits, each lowered to its hard limit. Anything that is
    not exactly the six positive integers is refused."""
    if not isinstance(raw, dict) or set(raw) != set(HARD_LIMITS):
        raise _Refusal("invalid_request")
    out = {}
    for name, hard in HARD_LIMITS.items():
        value = raw[name]
        if isinstance(value, bool) or not isinstance(value, int) or value < 1:
            raise _Refusal("invalid_request")
        out[name] = min(value, hard)
    return out


def _decode(event):
    if not isinstance(event, dict):
        raise _Refusal("invalid_request")
    kind = event.get("kind")
    data = event.get("data")
    if kind not in KINDS or not isinstance(data, str):
        raise _Refusal("invalid_request")
    limits = _effective_limits(event.get("limits"))
    # base64 is 4 characters for 3 bytes: refuse before decoding.
    if len(data) > 4 * ((MAX_INPUT_BYTES + 2) // 3):
        raise _Refusal("too_large")
    try:
        raw = base64.b64decode(data, validate=True)
    except (binascii.Error, ValueError):
        raise _Refusal("invalid_request")
    if len(raw) > MAX_INPUT_BYTES:
        raise _Refusal("too_large")
    return kind, raw, limits


def _check_deadline(deadline):
    if _now() > deadline:
        raise _Refusal("timeout")


# ------------------------------------------------------------------ xlsx


def _check_archive(raw):
    try:
        archive = zipfile.ZipFile(io.BytesIO(raw))
    except (zipfile.BadZipFile, OSError, ValueError):
        raise _Refusal("unreadable")
    with archive:
        infos = archive.infolist()
        if len(infos) > MAX_ARCHIVE_ENTRIES:
            raise _Refusal("archive_too_large")
        total = 0
        for info in infos:
            if info.flag_bits & 0x1:
                raise _Refusal("unreadable")
            total += info.file_size
            if total > MAX_UNCOMPRESSED_BYTES:
                raise _Refusal("archive_too_large")
            if (
                info.file_size > RATIO_CHECK_MIN_BYTES
                and info.file_size > MAX_COMPRESSION_RATIO * max(info.compress_size, 1)
            ):
                raise _Refusal("archive_too_large")
        if "xl/workbook.xml" not in {i.filename for i in infos}:
            raise _Refusal("unreadable")


def _cell(value, counter):
    if value is None:
        return None
    if isinstance(value, bool):
        return value
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else str(value)
    if isinstance(value, (datetime.date, datetime.time)):
        text = value.isoformat()
    else:
        text = str(value)
    text = text[:MAX_CELL_CHARS]
    counter["chars"] += len(text)
    return text


def _parse_xlsx(raw, limits, deadline):
    _check_archive(raw)
    try:
        workbook = openpyxl.load_workbook(
            io.BytesIO(raw), read_only=True, data_only=True, keep_links=False
        )
    except Exception:
        raise _Refusal("unreadable")
    try:
        names = list(workbook.sheetnames)
        if len(names) > limits["maxSheets"]:
            raise _Refusal("too_many_sheets")
        counter = {"chars": 0}
        kept = 0
        scanned = 0
        sheets = []
        for name in names:
            sheet = workbook[name]
            rows = []
            pending_empty = 0
            if hasattr(sheet, "iter_rows"):
                try:
                    for row in sheet.iter_rows(values_only=True):
                        scanned += 1
                        if scanned > MAX_SCANNED_ROWS:
                            raise _Refusal("too_many_rows")
                        if scanned % 100 == 0:
                            _check_deadline(deadline)
                        cells = list(row)
                        while cells and cells[-1] is None:
                            cells.pop()
                        if not cells:
                            pending_empty += 1
                            continue
                        if len(cells) > limits["maxColumns"]:
                            raise _Refusal("too_many_columns")
                        if kept + pending_empty + 1 > limits["maxRows"]:
                            raise _Refusal("too_many_rows")
                        rows.extend([] for _ in range(pending_empty))
                        kept += pending_empty + 1
                        pending_empty = 0
                        rows.append([_cell(c, counter) for c in cells])
                        if counter["chars"] > limits["maxChars"]:
                            raise _Refusal("output_too_large")
                except _Refusal:
                    raise
                except Exception:
                    raise _Refusal("unreadable")
            sheets.append({"name": str(name)[:MAX_CELL_CHARS], "rows": rows})
        return {"kind": "xlsx", "sheets": sheets, "rowCount": kept}
    finally:
        workbook.close()


# ------------------------------------------------------------------- pdf


def _parse_pdf(raw, limits, deadline):
    try:
        document = pdfplumber.open(io.BytesIO(raw))
    except Exception:
        raise _Refusal("unreadable")
    try:
        with document:
            try:
                count = len(document.pages)
            except Exception:
                raise _Refusal("unreadable")
            if count > limits["maxPages"]:
                raise _Refusal("too_many_pages")
            pages = []
            empty = []
            chars = 0
            for number, page in enumerate(document.pages, start=1):
                _check_deadline(deadline)
                try:
                    text = page.extract_text() or ""
                    page.flush_cache()
                except Exception:
                    raise _Refusal("unreadable")
                chars += len(text)
                if chars > limits["maxChars"]:
                    raise _Refusal("output_too_large")
                if not text.strip():
                    empty.append(number)
                pages.append({"page": number, "text": text})
            return {
                "kind": "pdf",
                "pageCount": count,
                "pages": pages,
                "pagesWithoutText": empty,
            }
    except _Refusal:
        raise
    except Exception:
        raise _Refusal("unreadable")


def handler(event, context):
    try:
        kind, raw, limits = _decode(event)
        deadline = _now() + limits["timeoutSeconds"]
        if kind == "xlsx":
            return _parse_xlsx(raw, limits, deadline)
        return _parse_pdf(raw, limits, deadline)
    except _Refusal as refusal:
        return {"error": refusal.code}
    except Exception:
        return {"error": "parse_failed"}
