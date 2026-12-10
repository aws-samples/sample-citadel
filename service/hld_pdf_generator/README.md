# HLD PDF Generator Lambda

Lambda container function that automatically generates PDF from HLD markdown documents.

## Trigger

S3 event notification when `*/design/high_level_design.md` is created in the sessions bucket.

## Process

1. Receives S3 event notification
2. Downloads markdown file from S3
3. Runs pandoc with xelatex to generate PDF
4. Uploads PDF to same location (`.md` → `.pdf`)

## Input hardening

The markdown is untrusted, so pandoc reads it with `raw_tex`, `raw_html`, `raw_attribute` and the TeX math extensions (`tex_math_dollars`, `tex_math_single_backslash`, `tex_math_double_backslash`) turned off, and a Lua filter drops raw nodes and renders any Math node as plain code text. A `$...$` in a document is therefore ordinary text, and no TeX from the document reaches xelatex.

## Dependencies

- Pandoc 3.1.11
- TeX Live with xelatex
- Python 3.12 (AWS Lambda base image)

## Output

PDF saved to: `s3://{bucket}/{session_id}/design/high_level_design.pdf`
