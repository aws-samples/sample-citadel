"""Tests for arbiter/docparse/docparse_index.py (CIT-787).

The parser Lambda is a pure function of bytes: it holds no AWS grant, reads no
object and opens no connection. These tests run it on real xlsx and PDF
fixtures built in memory (openpyxl; a hand-written PDF) and on hostile ones:
a zip bomb, an encrypted archive, a workbook with too many sheets or rows, a
PDF with too many pages. Every refusal is a short code and never an exception
message.
"""
import base64
import datetime
import io
import itertools
import os
import sys
import zipfile

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import docparse_index as dp  # noqa: E402
from openpyxl import Workbook  # noqa: E402

LIMITS = {
    "maxSheets": 3,
    "maxRows": 50,
    "maxColumns": 10,
    "maxPages": 4,
    "maxChars": 5000,
    "timeoutSeconds": 10,
}


def call(kind, data, limits=None):
    event = {
        "kind": kind,
        "data": base64.b64encode(data).decode("ascii"),
        "limits": LIMITS if limits is None else limits,
    }
    return dp.handler(event, None)


def xlsx_bytes(build):
    wb = Workbook()
    build(wb)
    out = io.BytesIO()
    wb.save(out)
    return out.getvalue()


def pdf_bytes(pages):
    """A valid PDF with one Helvetica text line per page ('' = a blank page)."""
    objs = []

    def add(body):
        objs.append(body)
        return len(objs)

    cat = add(None)
    pages_id = add(None)
    font = add(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    kids = []
    for text in pages:
        stream = (
            b"BT /F1 12 Tf 72 700 Td (" + text.encode("latin-1") + b") Tj ET"
            if text
            else b""
        )
        content = add(
            b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"\nendstream"
        )
        page = add(
            (
                "<< /Type /Page /Parent %d 0 R /MediaBox [0 0 612 792] "
                "/Resources << /Font << /F1 %d 0 R >> >> /Contents %d 0 R >>"
                % (pages_id, font, content)
            ).encode()
        )
        kids.append(page)
    objs[cat - 1] = ("<< /Type /Catalog /Pages %d 0 R >>" % pages_id).encode()
    objs[pages_id - 1] = (
        "<< /Type /Pages /Count %d /Kids [%s] >>"
        % (len(kids), " ".join("%d 0 R" % k for k in kids))
    ).encode()
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for i, body in enumerate(objs, start=1):
        offsets.append(len(out))
        out += b"%d 0 obj\n" % i + body + b"\nendobj\n"
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1)
    for off in offsets:
        out += b"%010d 00000 n \n" % off
    out += (
        b"trailer\n<< /Size %d /Root %d 0 R >>\nstartxref\n%d\n%%%%EOF\n"
        % (len(objs) + 1, cat, xref)
    )
    return bytes(out)


# --------------------------------------------------------------------------
# xlsx
# --------------------------------------------------------------------------


def test_xlsx_values_of_every_sheet_are_returned_in_order():
    def build(wb):
        ws = wb.active
        ws.title = "Sales"
        ws.append(["region", "units", "price", "closed", "when"])
        ws.append(["north", 3, 2.5, True, datetime.datetime(2026, 1, 2, 3, 4, 5)])
        ws.append([None, None, None, None, None])
        ws.append(["south", 7, 1.25, False, datetime.date(2026, 2, 3)])
        wb.create_sheet("Notes").append(["hello"])

    out = call("xlsx", xlsx_bytes(build))

    assert out["kind"] == "xlsx"
    assert [s["name"] for s in out["sheets"]] == ["Sales", "Notes"]
    assert out["sheets"][0]["rows"] == [
        ["region", "units", "price", "closed", "when"],
        ["north", 3, 2.5, True, "2026-01-02T03:04:05"],
        [],
        ["south", 7, 1.25, False, "2026-02-03T00:00:00"],
    ]
    assert out["sheets"][1]["rows"] == [["hello"]]
    assert out["rowCount"] == 5


def test_xlsx_formula_is_never_evaluated_the_cached_value_is_returned():
    def build(wb):
        ws = wb.active
        ws["A1"] = 2
        ws["A2"] = "=A1*21"

    out = call("xlsx", xlsx_bytes(build))

    # openpyxl writes no cached value, so there is nothing to return: the
    # formula text must not come back and must not be computed. The empty row
    # that the formula cell leaves is a trailing one and is dropped.
    assert out["sheets"][0]["rows"] == [[2]]


def test_xlsx_with_more_sheets_than_the_limit_is_refused():
    def build(wb):
        for i in range(4):
            wb.create_sheet("s%d" % i)

    assert call("xlsx", xlsx_bytes(build)) == {"error": "too_many_sheets"}


def test_xlsx_with_more_rows_than_the_limit_is_refused_not_truncated():
    def build(wb):
        ws = wb.active
        for i in range(LIMITS["maxRows"] + 1):
            ws.append([i])

    assert call("xlsx", xlsx_bytes(build)) == {"error": "too_many_rows"}


def test_xlsx_rows_are_counted_across_all_sheets():
    def build(wb):
        for name in ("a", "b"):
            ws = wb.create_sheet(name)
            for i in range(30):
                ws.append([i])

    assert call("xlsx", xlsx_bytes(build)) == {"error": "too_many_rows"}


def test_xlsx_with_more_columns_than_the_limit_is_refused():
    def build(wb):
        wb.active.append(list(range(LIMITS["maxColumns"] + 1)))

    assert call("xlsx", xlsx_bytes(build)) == {"error": "too_many_columns"}


def test_xlsx_with_more_text_than_the_limit_is_refused():
    def build(wb):
        ws = wb.active
        for _ in range(10):
            ws.append(["x" * 900])

    assert call("xlsx", xlsx_bytes(build)) == {"error": "output_too_large"}


def test_xlsx_cell_text_is_cut_at_the_cell_limit():
    def build(wb):
        wb.active.append(["y" * 5000])

    out = call("xlsx", xlsx_bytes(build), dict(LIMITS, maxChars=100000))

    assert len(out["sheets"][0]["rows"][0][0]) == dp.MAX_CELL_CHARS


def test_xlsx_zip_bomb_is_refused_before_any_workbook_is_read():
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("xl/workbook.xml", b"0" * (dp.MAX_UNCOMPRESSED_BYTES + 1))

    assert call("xlsx", out.getvalue()) == {"error": "archive_too_large"}


def test_xlsx_archive_with_too_many_entries_is_refused():
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as z:
        for i in range(dp.MAX_ARCHIVE_ENTRIES + 1):
            z.writestr("f%d" % i, b"")

    assert call("xlsx", out.getvalue()) == {"error": "archive_too_large"}


def test_xlsx_archive_with_a_high_compression_ratio_is_refused():
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("xl/sheet.xml", b"0" * (3 * 1024 * 1024))

    assert call("xlsx", out.getvalue()) == {"error": "archive_too_large"}


def test_xlsx_encrypted_archive_entry_is_refused_by_the_archive_check():
    def build(wb):
        wb.active.append(["secret"])

    raw = bytearray(xlsx_bytes(build))
    # Set the "encrypted" bit (bit 0) of the general purpose flag of the first
    # entry, in its local header (offset 6) and its central directory entry.
    raw[6] |= 1
    central = raw.index(b"PK\x01\x02")
    raw[central + 8] |= 1

    with pytest.raises(dp._Refusal) as refused:
        dp._check_archive(bytes(raw))
    assert refused.value.code == "unreadable"
    assert call("xlsx", bytes(raw)) == {"error": "unreadable"}


def test_a_zip_that_is_not_a_workbook_is_unreadable():
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as z:
        z.writestr("readme.txt", b"hello")

    assert call("xlsx", out.getvalue()) == {"error": "unreadable"}


def test_garbage_is_unreadable_and_no_exception_text_is_returned():
    out = call("xlsx", b"PK\x03\x04 this is not a zip")

    assert out == {"error": "unreadable"}


def test_a_macro_enabled_workbook_is_not_a_macro_runner():
    # keep_vba stays False: the vbaProject part is dropped, never loaded.
    def build(wb):
        wb.active.append(["ok"])

    data = xlsx_bytes(build)
    out = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(data)) as src, zipfile.ZipFile(
        out, "w", zipfile.ZIP_DEFLATED
    ) as dst:
        for item in src.infolist():
            dst.writestr(item, src.read(item.filename))
        dst.writestr("xl/vbaProject.bin", b"\x00VBA")

    result = call("xlsx", out.getvalue())

    assert result["sheets"][0]["rows"] == [["ok"]]


# --------------------------------------------------------------------------
# pdf
# --------------------------------------------------------------------------


def test_pdf_text_of_each_page_is_returned_with_its_page_number():
    out = call("pdf", pdf_bytes(["First page", "Second page"]))

    assert out["kind"] == "pdf"
    assert out["pageCount"] == 2
    assert [p["text"] for p in out["pages"]] == ["First page", "Second page"]
    assert [p["page"] for p in out["pages"]] == [1, 2]
    assert out["pagesWithoutText"] == []


def test_pdf_pages_without_a_text_layer_are_listed():
    out = call("pdf", pdf_bytes(["Has text", "", "Also text"]))

    assert out["pageCount"] == 3
    assert out["pagesWithoutText"] == [2]


def test_pdf_with_more_pages_than_the_limit_is_refused_before_any_text_is_read():
    out = call("pdf", pdf_bytes(["p"] * (LIMITS["maxPages"] + 1)))

    assert out == {"error": "too_many_pages"}


def test_pdf_with_more_text_than_the_limit_is_refused():
    out = call("pdf", pdf_bytes(["w" * 200] * 4), dict(LIMITS, maxChars=500))

    assert out == {"error": "output_too_large"}


def test_pdf_that_is_not_a_pdf_is_unreadable():
    assert call("pdf", b"%PDF-1.4 truncated") == {"error": "unreadable"}


def test_pdf_past_the_time_limit_is_refused(monkeypatch):
    clock = itertools.chain([0.0, 0.0], itertools.repeat(99.0))
    monkeypatch.setattr(dp, "_now", lambda: next(clock))

    out = call("pdf", pdf_bytes(["a", "b", "c"]))

    assert out == {"error": "timeout"}


# --------------------------------------------------------------------------
# the request itself
# --------------------------------------------------------------------------


@pytest.mark.parametrize(
    "event",
    [
        None,
        {},
        {"kind": "docx", "data": "", "limits": LIMITS},
        {"kind": "xlsx", "data": 5, "limits": LIMITS},
        {"kind": "xlsx", "data": "%%%not base64%%%", "limits": LIMITS},
        {"kind": "xlsx", "data": "AAAA"},
        {"kind": "xlsx", "data": "AAAA", "limits": {"maxSheets": 1}},
        {"kind": "xlsx", "data": "AAAA", "limits": dict(LIMITS, maxRows=0)},
        {"kind": "xlsx", "data": "AAAA", "limits": dict(LIMITS, maxRows="9")},
        {"kind": "xlsx", "data": "AAAA", "limits": dict(LIMITS, extra=1)},
    ],
)
def test_a_malformed_request_is_refused_with_invalid_request(event):
    assert dp.handler(event, None) == {"error": "invalid_request"}


def test_limits_above_the_hard_caps_are_lowered_to_them():
    limits = dp._effective_limits(
        dict(LIMITS, maxRows=10**9, maxPages=10**9, maxChars=10**12)
    )

    assert limits["maxRows"] == dp.HARD_LIMITS["maxRows"]
    assert limits["maxPages"] == dp.HARD_LIMITS["maxPages"]
    assert limits["maxChars"] == dp.HARD_LIMITS["maxChars"]


def test_data_over_the_byte_cap_is_refused_before_it_is_decoded():
    big = base64.b64encode(b"0" * (dp.MAX_INPUT_BYTES + 1)).decode("ascii")

    out = dp.handler({"kind": "xlsx", "data": big, "limits": LIMITS}, None)

    assert out == {"error": "too_large"}


def test_handler_never_raises_whatever_the_parser_does(monkeypatch):
    def boom(*_a, **_k):
        raise RuntimeError("secret internal detail")

    monkeypatch.setattr(dp, "_parse_xlsx", boom)

    out = call("xlsx", b"PK\x03\x04")

    assert out == {"error": "parse_failed"}


def test_the_module_imports_nothing_that_can_reach_the_network_or_aws():
    with open(dp.__file__, encoding="utf-8") as handle:
        source = handle.read()

    for forbidden in ("boto3", "botocore", "requests", "urllib", "socket", "subprocess", "eval(", "exec("):
        assert forbidden not in source
