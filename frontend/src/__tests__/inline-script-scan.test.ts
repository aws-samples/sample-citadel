/**
 * Unit tests for the inline-script scanner that backs the build guard
 * (scripts/assert-no-inline-script.mjs).
 *
 * The CloudFront response headers policy sends `script-src 'self'` with no
 * 'unsafe-inline' and no hash allow-list, so the browser blocks every
 * inline <script> body, every inline event-handler attribute and every
 * `javascript:` URL. The scanner must find all three in built HTML, and must
 * not flag the shape Vite emits (an external module script).
 */
import { createRequire } from "node:module";

type Finding = {
  kind: "inline-script" | "inline-event-handler" | "javascript-url";
  detail: string;
};
type ScanHtml = (html: string) => Finding[];

const load = createRequire(__filename);
const { scanHtml } = load("../../scripts/lib/inline-script-scan.cjs") as {
  scanHtml: ScanHtml;
};

const kinds = (html: string): string[] => scanHtml(html).map((f) => f.kind);

describe("scanHtml: allowed shapes", () => {
  it("accepts the Vite output shape: an external module script and a stylesheet", () => {
    const html = `<!DOCTYPE html><html><head>
      <script type="module" crossorigin src="/assets/index-abc.js"></script>
      <link rel="stylesheet" crossorigin href="/assets/index-abc.css">
    </head><body><div id="root"></div></body></html>`;
    expect(scanHtml(html)).toEqual([]);
  });

  it("accepts an external script whose element body is only whitespace", () => {
    expect(scanHtml(`<script src="/a.js">\n  </script>`)).toEqual([]);
  });

  it("ignores script markup inside HTML comments", () => {
    const html = `<!-- <script>alert(1)</script> <a onclick="x()">y</a> --><p>ok</p>`;
    expect(scanHtml(html)).toEqual([]);
  });

  it("allows non-executable JSON data blocks, which CSP does not govern", () => {
    const html =
      `<script type="application/json">{"a":1}</script>` +
      `<script type="application/ld+json">{"@context":"https://schema.org"}</script>`;
    expect(scanHtml(html)).toEqual([]);
  });

  it("does not flag attributes that only resemble handlers or use the word javascript", () => {
    const html =
      `<meta name="viewport" content="width=device-width">` +
      `<link rel="icon" crossorigin href="/favicon.ico">` +
      `<a href="https://example.com/javascript:docs" data-online="1">x</a>`;
    expect(scanHtml(html)).toEqual([]);
  });
});

describe("scanHtml: inline scripts", () => {
  it("flags an inline script body", () => {
    const found = scanHtml(`<script>window.__x = 1;</script>`);
    expect(found).toHaveLength(1);
    expect(found[0].kind).toBe("inline-script");
    expect(found[0].detail).toContain("window.__x = 1;");
  });

  it("flags an inline module script", () => {
    expect(kinds(`<script type="module">import("/a.js")</script>`)).toEqual([
      "inline-script",
    ]);
  });

  it("flags an importmap, which CSP also governs", () => {
    expect(kinds(`<script type="importmap">{"imports":{}}</script>`)).toEqual([
      "inline-script",
    ]);
  });

  it("flags a script element with neither src nor body", () => {
    expect(kinds(`<script></script>`)).toEqual(["inline-script"]);
  });

  it("flags a body on a script that also has a src", () => {
    expect(kinds(`<script src="/a.js">alert(1)</script>`)).toEqual([
      "inline-script",
    ]);
  });

  it("matches the tag case-insensitively", () => {
    expect(kinds(`<SCRIPT>alert(1)</SCRIPT>`)).toEqual(["inline-script"]);
  });

  it("treats a > inside a quoted attribute value as part of the tag", () => {
    expect(kinds(`<script data-x="a>b">alert(1)</script>`)).toEqual([
      "inline-script",
    ]);
  });

  it("does not treat markup inside a script body as separate elements", () => {
    const found = scanHtml(`<script>var s = '<a onclick="x()">';</script>`);
    expect(found.map((f) => f.kind)).toEqual(["inline-script"]);
  });

  it("reports every inline script, not just the first", () => {
    expect(
      kinds(
        `<script>a()</script><script src="/ok.js"></script><script>b()</script>`,
      ),
    ).toEqual(["inline-script", "inline-script"]);
  });

  it("truncates a long body in the detail so the log stays readable", () => {
    const body = "x".repeat(500);
    const [finding] = scanHtml(`<script>${body}</script>`);
    expect(finding.detail.length).toBeLessThan(200);
  });
});

describe("scanHtml: inline event handlers", () => {
  it.each([
    [`<button onclick="go()">x</button>`, "onclick"],
    [`<body ONLOAD="init()">`, "onload"],
    [`<img src="/a.png" onerror='x()'>`, "onerror"],
    [`<div onmouseover=go()>x</div>`, "onmouseover"],
  ])("flags %s", (html, attr) => {
    const found = scanHtml(html);
    expect(found).toHaveLength(1);
    expect(found[0].kind).toBe("inline-event-handler");
    expect(found[0].detail.toLowerCase()).toContain(attr);
  });

  it("flags a handler on a tag that follows an external script", () => {
    expect(kinds(`<script src="/a.js"></script><body onload="x()">`)).toEqual([
      "inline-event-handler",
    ]);
  });
});

describe("scanHtml: javascript: URLs", () => {
  it.each([
    [`<a href="javascript:alert(1)">x</a>`],
    [`<a href=" JaVaScRiPt:alert(1)">x</a>`],
    [`<a href="java\tscript:alert(1)">x</a>`],
    [`<form action='javascript:void(0)'></form>`],
    [`<iframe src=javascript:alert(1)></iframe>`],
  ])("flags %s", (html) => {
    expect(kinds(html)).toEqual(["javascript-url"]);
  });
});

describe("scanHtml: nested and overlapping tags", () => {
  it("reads `<scr<script>ipt>` as one element named `scr<script`, as a browser does", () => {
    // No script element exists here; sanitising by removing `<script>` would
    // have joined the halves back into a real one.
    expect(scanHtml(`<scr<script>ipt>alert(1)</script>`)).toEqual([]);
  });

  it("still flags a real script that follows a nested `<scr<script>ipt>` fragment", () => {
    expect(kinds(`<scr<script>ipt><script>alert(1)</script>`)).toEqual([
      "inline-script",
    ]);
  });

  it("flags a script that follows a stray `<`", () => {
    expect(kinds(`<<script>alert(1)</script>`)).toEqual(["inline-script"]);
  });

  it("does not let a comment opener inside a tag name hide a later script", () => {
    expect(kinds(`<!<!-- -->--><script>alert(1)</script>`)).toEqual([
      "inline-script",
    ]);
  });

  it("flags handlers on a tag that follows an overlapping comment fragment", () => {
    expect(kinds(`<!--<!-- x -->--><a onclick="x()">y</a>`)).toEqual([
      "inline-event-handler",
    ]);
  });

  it("flags a script element that is never closed, which runs to the end of the page", () => {
    expect(kinds(`<script>alert(1)`)).toEqual(["inline-script"]);
  });

  it("closes a script body at `</script` followed by whitespace or a slash", () => {
    expect(kinds(`<script>a()</script ><a onclick="x()">y</a>`)).toEqual([
      "inline-script",
      "inline-event-handler",
    ]);
  });

  it("does not close a script body at `</scripts>`", () => {
    expect(kinds(`<script>a()</scripts><b onclick="x()"></script>`)).toEqual([
      "inline-script",
    ]);
  });
});
