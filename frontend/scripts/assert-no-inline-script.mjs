// CSP guard over build output, not a general HTML linter.
//
// The CloudFront policy is `script-src 'self'` with no 'unsafe-inline' and no
// hash allow-list (backend/lib/frontend-stack.ts), so a built page that
// carries an inline <script> body, an inline event-handler attribute or a
// `javascript:` URL is broken in the browser. This runs after `vite build`
// and fails the build on any of them, so the first sign is a red build rather
// than a console error from a user.
//
// Every .html file under the build output is scanned. It never passes
// vacuously: a missing output directory, or an output with no index.html, is
// an error.
//
// The output directory is the build.outDir declared in vite.config.ts
// (falling back to `build`), same as assert-no-third-party-script-hosts.mjs.
//
// Usage: node scripts/assert-no-inline-script.mjs [outDir]

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { scanHtml } = require("./lib/inline-script-scan.cjs");

const defaultOutDir = "build";
const frontendRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const readOutDirFromViteConfig = () => {
  const configPath = join(frontendRoot, "vite.config.ts");
  if (!existsSync(configPath)) {
    return defaultOutDir;
  }
  const match = readFileSync(configPath, "utf8").match(
    /outDir\s*:\s*['"]([^'"]+)['"]/,
  );
  return match ? match[1] : defaultOutDir;
};

const collectHtmlFiles = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const fullPath = join(dir, name);
    if (statSync(fullPath).isDirectory()) {
      return collectHtmlFiles(fullPath);
    }
    return name.endsWith(".html") ? [fullPath] : [];
  });

const fail = (message) => {
  console.error(`assert-no-inline-script: ${message}`);
  process.exit(1);
};

const outDir =
  process.argv[2] ?? join(frontendRoot, readOutDirFromViteConfig());

if (!existsSync(outDir) || !statSync(outDir).isDirectory()) {
  fail(`build output directory not found: ${outDir}`);
}

if (!existsSync(join(outDir, "index.html"))) {
  fail(
    `no index.html in ${outDir}; nothing meaningful was scanned, refusing to pass`,
  );
}

const htmlFiles = collectHtmlFiles(outDir);
let findingCount = 0;

for (const filePath of htmlFiles) {
  const findings = scanHtml(readFileSync(filePath, "utf8"));
  for (const { kind, detail } of findings) {
    findingCount += 1;
    console.error(
      `${relative(outDir, filePath)}: ${kind}: ${detail}\n` +
        "  script-src is 'self' with no unsafe-inline or hashes, so the browser blocks this.\n" +
        "  Move the code into the module bundle (src/) or remove it.",
    );
  }
}

if (findingCount > 0) {
  fail(`${findingCount} inline script construct(s) in ${outDir}`);
}

console.log(
  `assert-no-inline-script: OK (${htmlFiles.length} html file(s) in ${outDir})`,
);
