// Pure scanner for HTML that must run under a `script-src 'self'` policy.
//
// The CloudFront response headers policy (backend/lib/frontend-stack.ts) sends
// `script-src 'self'` with no 'unsafe-inline' and no hash or nonce allow-list.
// Under that policy the browser refuses:
//   - every <script> element that carries its code inline,
//   - every inline event-handler attribute (onclick="...", onload="...", ...),
//   - every `javascript:` URL.
// This module finds those three shapes in an HTML string. It is a CommonJS
// file so the build-time CLI (scripts/assert-no-inline-script.mjs) and the
// Jest tests can both load it. It has no dependencies and does no I/O.
//
// It is a single-pass tokenizer that follows the HTML tokenization rules for
// the cases that matter here: comments, tag names, quoted and unquoted
// attribute values (a quoted value may contain `>`), and raw-text script
// bodies. It never rewrites or strips the input, so there is no sanitisation
// step that one pass could leave half done (`<scr<script>ipt>` is read the way
// a browser reads it: an element named `scr<script`, not a script). It does
// not repair malformed HTML.

"use strict";

const PREVIEW_LENGTH = 80;

// Script types the browser never executes, so CSP does not govern them.
// `importmap` and `speculationrules` are deliberately not listed: CSP applies.
const DATA_BLOCK_TYPES = new Set(["application/json", "application/ld+json"]);

const isAsciiLetter = (ch) => /^[A-Za-z]$/.test(ch);
const isHtmlSpace = (ch) =>
  ch === " " || ch === "\t" || ch === "\n" || ch === "\f" || ch === "\r";

/** ASCII case-insensitive match of `word` (lower case) at `index`. */
function matchesAt(html, index, word) {
  if (index + word.length > html.length) {
    return false;
  }
  for (let k = 0; k < word.length; k += 1) {
    const code = html.charCodeAt(index + k);
    const folded = code >= 65 && code <= 90 ? code + 32 : code;
    if (folded !== word.charCodeAt(k)) {
      return false;
    }
  }
  return true;
}

/**
 * Read one tag starting at `start`, which is the index of its `<`. For an end
 * tag the `/` is skipped by the caller passing `nameStart`.
 *
 * @returns {{ name: string, attributes: { name: string, value: string }[], end: number }}
 *   `end` is the index just past the closing `>` (or the input length).
 */
function readTag(html, nameStart) {
  let i = nameStart;
  while (
    i < html.length &&
    !isHtmlSpace(html[i]) &&
    html[i] !== "/" &&
    html[i] !== ">"
  ) {
    i += 1;
  }
  const name = html.slice(nameStart, i).toLowerCase();
  const attributes = [];

  while (i < html.length) {
    while (i < html.length && (isHtmlSpace(html[i]) || html[i] === "/")) {
      i += 1;
    }
    if (i >= html.length) {
      break;
    }
    if (html[i] === ">") {
      return { name, attributes, end: i + 1 };
    }
    // Attribute name. A leading `=` belongs to the name, as in the spec.
    const attrStart = i;
    i += 1;
    while (
      i < html.length &&
      !isHtmlSpace(html[i]) &&
      html[i] !== "/" &&
      html[i] !== ">" &&
      html[i] !== "="
    ) {
      i += 1;
    }
    const attrName = html.slice(attrStart, i).toLowerCase();
    while (i < html.length && isHtmlSpace(html[i])) {
      i += 1;
    }
    let value = "";
    if (html[i] === "=") {
      i += 1;
      while (i < html.length && isHtmlSpace(html[i])) {
        i += 1;
      }
      const quote = html[i];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, i + 1);
        const valueEnd = close === -1 ? html.length : close;
        value = html.slice(i + 1, valueEnd);
        i = close === -1 ? html.length : close + 1;
      } else {
        const valueStart = i;
        while (i < html.length && !isHtmlSpace(html[i]) && html[i] !== ">") {
          i += 1;
        }
        value = html.slice(valueStart, i);
      }
    }
    attributes.push({ name: attrName, value });
  }
  return { name, attributes, end: html.length };
}

/**
 * Find where a raw-text script body ends: the index of the `</script` that
 * closes it, or -1 when the element is never closed.
 */
function findScriptEnd(html, from) {
  let at = html.indexOf("</", from);
  while (at !== -1) {
    if (matchesAt(html, at + 2, "script")) {
      const after = html[at + 8];
      if (
        after === undefined ||
        isHtmlSpace(after) ||
        after === "/" ||
        after === ">"
      ) {
        return at;
      }
    }
    at = html.indexOf("</", at + 2);
  }
  return -1;
}

/** Index just past the comment that opens at `start` (`<!--`). */
function skipComment(html, start) {
  const bodyStart = start + 4;
  // `<!-->` and `<!--->` are complete, empty comments.
  if (html[bodyStart] === ">") {
    return bodyStart + 1;
  }
  if (html[bodyStart] === "-" && html[bodyStart + 1] === ">") {
    return bodyStart + 2;
  }
  let at = html.indexOf("--", bodyStart);
  while (at !== -1) {
    if (html[at + 2] === ">") {
      return at + 3;
    }
    if (html[at + 2] === "!" && html[at + 3] === ">") {
      return at + 4;
    }
    at = html.indexOf("--", at + 1);
  }
  return html.length;
}

/** Index just past the next `>` at or after `from`, or the input length. */
function skipPastGreaterThan(html, from) {
  const at = html.indexOf(">", from);
  return at === -1 ? html.length : at + 1;
}

function preview(text) {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > PREVIEW_LENGTH
    ? `${flat.slice(0, PREVIEW_LENGTH)}...`
    : flat;
}

/**
 * Browsers drop ASCII whitespace and control characters inside a URL scheme,
 * so `java\tscript:` and ` JaVaScRiPt:` both run. Normalise before comparing.
 */
function isJavascriptUrl(value) {
  // eslint-disable-next-line no-control-regex
  return /^javascript:/.test(
    value.replace(/[\u0000-\u0020]/g, "").toLowerCase(),
  );
}

/**
 * Scan an HTML string.
 *
 * @param {string} html
 * @returns {{ kind: 'inline-script' | 'inline-event-handler' | 'javascript-url', detail: string }[]}
 */
function scanHtml(html) {
  const findings = [];
  let i = 0;

  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      break;
    }
    const next = html[lt + 1];

    if (html.startsWith("<!--", lt)) {
      i = skipComment(html, lt);
    } else if (next === "!" || next === "?") {
      // Doctype, CDATA or processing instruction: no attributes to check.
      i = skipPastGreaterThan(html, lt + 2);
    } else if (next === "/") {
      i =
        html[lt + 2] !== undefined && isAsciiLetter(html[lt + 2])
          ? readTag(html, lt + 2).end
          : skipPastGreaterThan(html, lt + 2);
    } else if (next !== undefined && isAsciiLetter(next)) {
      const tag = readTag(html, lt + 1);
      i = tag.end;

      if (tag.name === "script") {
        // The body is raw text up to the closing tag: markup inside is not markup.
        const bodyEnd = findScriptEnd(html, tag.end);
        const body = html.slice(
          tag.end,
          bodyEnd === -1 ? html.length : bodyEnd,
        );
        i =
          bodyEnd === -1 ? html.length : skipPastGreaterThan(html, bodyEnd + 2);

        const src = tag.attributes.find((a) => a.name === "src");
        const type = (
          tag.attributes.find((a) => a.name === "type")?.value ?? ""
        )
          .trim()
          .toLowerCase();
        const hasBody = body.trim() !== "";
        if (!DATA_BLOCK_TYPES.has(type) && (!src || hasBody)) {
          findings.push({
            kind: "inline-script",
            detail: hasBody
              ? `<script> with inline body: ${preview(body)}`
              : "<script> with neither src nor body",
          });
        }
      }

      // Handlers and URLs count on every start tag, <script> included.
      for (const { name, value } of tag.attributes) {
        if (/^on[a-z]+$/.test(name)) {
          findings.push({
            kind: "inline-event-handler",
            detail: `<${tag.name}> ${name}="${preview(value)}"`,
          });
        } else if (isJavascriptUrl(value)) {
          findings.push({
            kind: "javascript-url",
            detail: `<${tag.name}> ${name}="${preview(value)}"`,
          });
        }
      }
    } else {
      // A lone `<` is text.
      i = lt + 1;
    }
  }

  return findings;
}

module.exports = { scanHtml };
