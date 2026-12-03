/**
 * Regression tests for the removed script-injection path.
 *
 * `next-themes` renders a `<script dangerouslySetInnerHTML>` (its
 * flash-of-wrong-theme guard) from its ThemeProvider. The only thing the app
 * used from it was `useTheme()` inside the sonner Toaster wrapper, and no
 * provider was ever mounted, so the hook always returned the default
 * ("system"). The package still shipped the script-rendering code in the
 * bundle, which is the one place in the build that can put an inline
 * <script> in the page, and the CloudFront policy (`script-src 'self'`)
 * blocks every such script.
 *
 * The wrapper now passes `theme="system"` directly and the dependency is gone.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { render } from "@testing-library/react";
import { Toaster } from "../components/ui/sonner";

const stubMatchMedia = (): void => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
    }),
  });
};

const frontendRoot = resolve(__dirname, "../..");
const srcRoot = join(frontendRoot, "src");

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      return name === "__tests__" || name === "__mocks__"
        ? []
        : sourceFiles(full);
    }
    return /\.(ts|tsx)$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name)
      ? [full]
      : [];
  });

describe("sonner Toaster wrapper", () => {
  beforeEach(() => {
    // jsdom has no matchMedia; sonner reads it to resolve theme="system".
    stubMatchMedia();
  });

  it("renders for real without putting any <script> element in the document", () => {
    expect(() => render(<Toaster />)).not.toThrow();
    expect(document.querySelectorAll("script")).toHaveLength(0);
  });

  it("does not import next-themes", () => {
    const source = readFileSync(
      join(srcRoot, "components", "ui", "sonner.tsx"),
      "utf8",
    );
    expect(source).not.toMatch(
      /from\s+["']next-themes["']|require\(\s*["']next-themes["']/,
    );
  });

  it("does not import next-themes anywhere in application source", () => {
    const importers = sourceFiles(srcRoot).filter((file) =>
      /from\s+["']next-themes["']|import\(\s*["']next-themes["']/.test(
        readFileSync(file, "utf8"),
      ),
    );
    expect(importers).toEqual([]);
  });
});

describe("script-injection primitives in application source", () => {
  const files = sourceFiles(srcRoot);

  it("scans a non-trivial number of source files", () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it.each([
    ["createElement of a script element", /createElement\(\s*["'`]script["'`]/],
    ["a <script> tag in a string or JSX", /<script[\s>]/i],
    ["insertAdjacentHTML", /\binsertAdjacentHTML\b/],
    ["document.write", /\bdocument\.write(ln)?\s*\(/],
    ["a javascript: URL", /["'`]\s*javascript:/i],
    ["eval", /(^|[^.\w])eval\s*\(/],
    ["new Function", /\bnew\s+Function\s*\(/],
  ])("has no %s", (_label, pattern) => {
    const offenders = files.filter((file) =>
      pattern.test(readFileSync(file, "utf8")),
    );
    expect(offenders.map((f) => f.replace(frontendRoot + "/", ""))).toEqual([]);
  });

  it("only uses dangerouslySetInnerHTML for the chart <style> element", () => {
    const users = files.filter((file) =>
      /dangerouslySetInnerHTML/.test(readFileSync(file, "utf8")),
    );
    expect(users.map((f) => f.replace(frontendRoot + "/", ""))).toEqual([
      "src/components/ui/chart.tsx",
    ]);
    const chart = readFileSync(users[0], "utf8");
    expect(chart).toMatch(/<style\s+dangerouslySetInnerHTML/);
  });
});

describe("dependencies", () => {
  it("no longer declares next-themes", () => {
    const pkg = JSON.parse(
      readFileSync(join(frontendRoot, "package.json"), "utf8"),
    ) as { dependencies: Record<string, string> };
    expect(pkg.dependencies).not.toHaveProperty("next-themes");
  });

  it("no longer resolves next-themes in the lockfile", () => {
    const lock = JSON.parse(
      readFileSync(join(frontendRoot, "package-lock.json"), "utf8"),
    ) as { packages: Record<string, unknown> };
    expect(lock.packages).not.toHaveProperty("node_modules/next-themes");
  });
});
