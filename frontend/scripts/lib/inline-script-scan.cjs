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
// It is a tokenizer, not a validator: it understands comments, quoted
// attribute values that contain `>`, and raw-text script bodies, which is
// enough for the output of `vite build`. It does not repair malformed HTML.

"use strict";

const PREVIEW_LENGTH = 80;

// Script types the browser never executes, so CSP does not govern them.
// `importmap` and `speculationrules` are deliberately not listed: CSP applies.
const DATA_BLOCK_TYPES = new Set(["application/json", "application/ld+json"]);

// One attribute-aware tag body: anything except `>`, or a quoted string.
const TAG_BODY = `(?:[^>"']|"[^"]*"|'[^']*')*`;
const SCRIPT_RE = new RegExp(
  `<script\\b(${TAG_BODY})>([\\s\\S]*?)<\\/script\\s*>`,
  "gi",
);
const TAG_RE = new RegExp(`<([a-zA-Z][^\\s/>]*)(${TAG_BODY})>`, "g");
const ATTR_RE =
  /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const COMMENT_RE = /<!--[\s\S]*?-->/g;

/** Parse the attribute text of one tag into `{ name, value }` pairs. */
function parseAttributes(text) {
  const attributes = [];
  ATTR_RE.lastIndex = 0;
  let match;
  while ((match = ATTR_RE.exec(text)) !== null) {
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    attributes.push({ name: match[1].toLowerCase(), value });
  }
  return attributes;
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
  const withoutComments = html.replace(COMMENT_RE, "");

  // 1. Script elements. Their bodies are raw text, so remove each element
  //    before looking for other tags: markup inside a body is not markup.
  const withoutScripts = withoutComments.replace(
    SCRIPT_RE,
    (_whole, tagText, body) => {
      const attributes = parseAttributes(tagText);
      const src = attributes.find((a) => a.name === "src");
      const type = (attributes.find((a) => a.name === "type")?.value ?? "")
        .trim()
        .toLowerCase();
      const hasBody = body.trim() !== "";
      const isDataBlock = DATA_BLOCK_TYPES.has(type);

      if (!isDataBlock && (!src || hasBody)) {
        findings.push({
          kind: "inline-script",
          detail: hasBody
            ? `<script> with inline body: ${preview(body)}`
            : "<script> with neither src nor body",
        });
      }
      // Event handlers and URLs on the <script> tag itself still count.
      return `<script${tagText}></script>`;
    },
  );

  // 2. Every other tag: inline handlers and javascript: URLs.
  TAG_RE.lastIndex = 0;
  let tag;
  while ((tag = TAG_RE.exec(withoutScripts)) !== null) {
    const tagName = tag[1].toLowerCase();
    for (const { name, value } of parseAttributes(tag[2])) {
      if (/^on[a-z]+$/.test(name)) {
        findings.push({
          kind: "inline-event-handler",
          detail: `<${tagName}> ${name}="${preview(value)}"`,
        });
      } else if (isJavascriptUrl(value)) {
        findings.push({
          kind: "javascript-url",
          detail: `<${tagName}> ${name}="${preview(value)}"`,
        });
      }
    }
  }

  return findings;
}

module.exports = { scanHtml };
