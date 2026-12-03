/**
 * Guard tests for the content security policy.
 *
 * The CloudFront policy is `script-src 'self'` with no 'unsafe-inline' and
 * no hashes, so the built index.html must contain no inline <script> body,
 * no inline event-handler attributes and no `javascript:` URLs.
 *
 * Two layers:
 *  - the CLI (scripts/assert-no-inline-script.mjs, wired into `npm run build`)
 *    is exercised against fixture directories, so its pass and fail paths are
 *    always covered;
 *  - when a build exists (`npm run build` ran first), the real build output
 *    is scanned too. `npm test` does not build, so that block is skipped
 *    without one; the CLI inside `npm run build` is the hard gate in CI.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const frontendRoot = resolve(__dirname, "../..");
const cli = join(frontendRoot, "scripts", "assert-no-inline-script.mjs");
const load = createRequire(__filename);
const { scanHtml } = load("../../scripts/lib/inline-script-scan.cjs") as {
  scanHtml: (html: string) => { kind: string; detail: string }[];
};

const CLEAN = `<!DOCTYPE html><html><head>
<script type="module" crossorigin src="/assets/index-abc.js"></script>
</head><body><div id="root"></div></body></html>`;

const run = (outDir: string) =>
  spawnSync(process.execPath, [cli, outDir], { encoding: "utf8" });

describe("assert-no-inline-script CLI", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "csp-guard-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("exits 0 for the Vite output shape", () => {
    writeFileSync(join(dir, "index.html"), CLEAN);
    const result = run(dir);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("OK");
  });

  it("exits 1 and names the file and kind for an inline script body", () => {
    writeFileSync(
      join(dir, "index.html"),
      CLEAN.replace("</head>", "<script>window.__x=1</script></head>"),
    );
    const result = run(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("index.html");
    expect(result.stderr).toContain("inline-script");
    expect(result.stderr).toContain("window.__x=1");
  });

  it("exits 1 for an inline event handler", () => {
    writeFileSync(
      join(dir, "index.html"),
      CLEAN.replace("<body>", `<body onload="init()">`),
    );
    const result = run(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("inline-event-handler");
  });

  it("exits 1 for a javascript: URL", () => {
    writeFileSync(
      join(dir, "index.html"),
      CLEAN.replace("<div", `<a href="javascript:void(0)">x</a><div`),
    );
    const result = run(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("javascript-url");
  });

  it("scans every .html file in the output, including nested ones", () => {
    writeFileSync(join(dir, "index.html"), CLEAN);
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub", "other.html"), `<script>alert(1)</script>`);
    const result = run(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("other.html");
  });

  it("refuses to pass when the output directory is missing", () => {
    const result = run(join(dir, "does-not-exist"));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("not found");
  });

  it("refuses to pass when the output has no index.html", () => {
    writeFileSync(join(dir, "other.html"), CLEAN);
    const result = run(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("index.html");
  });

  it("is wired into `npm run build` after the vite build", () => {
    const pkg = JSON.parse(
      readFileSync(join(frontendRoot, "package.json"), "utf8"),
    ) as { scripts: Record<string, string> };
    const build = pkg.scripts.build;
    expect(build).toContain("vite build");
    expect(build).toContain("scripts/assert-no-inline-script.mjs");
    expect(build.indexOf("vite build")).toBeLessThan(
      build.indexOf("assert-no-inline-script"),
    );
  });
});

const buildDir = join(frontendRoot, "build");
const hasBuild = existsSync(join(buildDir, "index.html"));
const describeBuilt = hasBuild ? describe : describe.skip;

const walk = (dir: string, ext: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return walk(full, ext);
    return name.endsWith(ext) ? [full] : [];
  });

describeBuilt("built output (requires `npm run build`)", () => {
  it("index.html has no inline script body, event handler or javascript: URL", () => {
    const html = readFileSync(join(buildDir, "index.html"), "utf8");
    expect(scanHtml(html)).toEqual([]);
  });

  it("index.html loads exactly one script, the external module entry", () => {
    const html = readFileSync(join(buildDir, "index.html"), "utf8");
    const scripts = [...html.matchAll(/<script\b[^>]*>/gi)].map((m) => m[0]);
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toMatch(/type="module"/);
    expect(scripts[0]).toMatch(/src="\/assets\/[^"]+\.js"/);
  });

  it("no JavaScript chunk creates a script element with inline text", () => {
    // next-themes shipped `createElement("script", {dangerouslySetInnerHTML})`
    // in the bundle; that is the injection path this guard keeps out.
    const offenders = walk(join(buildDir, "assets"), ".js").filter((file) =>
      /createElement\(\s*["'`]script["'`]\s*,\s*\{[^}]*dangerouslySetInnerHTML/.test(
        readFileSync(file, "utf8"),
      ),
    );
    expect(offenders).toEqual([]);
  });
});
