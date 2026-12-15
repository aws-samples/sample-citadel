import * as fs from 'fs';
import * as path from 'path';

/**
 * The sidebar focus ring (`ring-sidebar-ring` on every sidebar link and group
 * header) must have at least 3:1 contrast (WCAG 2.2 SC 1.4.11) against the
 * sidebar background and against the hover/active background.
 *
 * The sidebar tokens are achromatic (chroma 0), so oklch lightness L gives
 * relative luminance Y = L^3.
 */

const MIN_CONTRAST = 3;

function readCustomCss(): string {
  return fs.readFileSync(path.resolve(__dirname, '..', 'custom.css'), 'utf-8');
}

/** Body of the first block whose selector is exactly `selector`. */
function scopeBody(css: string, selector: string): string {
  const start = css.search(new RegExp(`(^|\\n)${selector.replace('.', '\\.')}\\s*\\{`));
  if (start < 0) throw new Error(`scope ${selector} not found`);
  const open = css.indexOf('{', start);
  const close = css.indexOf('}', open);
  return css.slice(open + 1, close);
}

function achromaticLuminance(css: string, scope: string, name: string): number {
  const body = scopeBody(css, scope);
  const match = body.match(new RegExp(`${name}:\\s*oklch\\(\\s*([\\d.]+)\\s+0\\s+0\\s*\\)`));
  if (!match) throw new Error(`${name} in ${scope} is not an achromatic oklch value`);
  return Math.pow(parseFloat(match[1]), 3);
}

function contrast(a: number, b: number): number {
  const hi = Math.max(a, b);
  const lo = Math.min(a, b);
  return (hi + 0.05) / (lo + 0.05);
}

describe('sidebar focus ring contrast', () => {
  const css = readCustomCss();

  describe.each([':root', '.dark'])('%s', (scope) => {
    it.each(['--sidebar', '--sidebar-accent'])(
      `--sidebar-ring has at least ${MIN_CONTRAST}:1 contrast against %s`,
      (background) => {
        const ring = achromaticLuminance(css, scope, '--sidebar-ring');
        const bg = achromaticLuminance(css, scope, background);
        expect(contrast(ring, bg)).toBeGreaterThanOrEqual(MIN_CONTRAST);
      },
    );
  });

  it('computes the ratios of the reviewed values (0.708 against 0.205 and 0.269)', () => {
    const ring = Math.pow(0.708, 3);
    expect(contrast(ring, Math.pow(0.205, 3))).toBeCloseTo(6.91, 1);
    expect(contrast(ring, Math.pow(0.269, 3))).toBeCloseTo(5.83, 1);
  });
});
