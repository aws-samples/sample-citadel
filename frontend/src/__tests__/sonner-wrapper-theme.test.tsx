/**
 * The sonner Toaster wrapper used to read its theme from next-themes'
 * useTheme(). No ThemeProvider was ever mounted, so the hook returned its
 * default and the wrapper always passed theme="system". next-themes (whose
 * ThemeProvider renders an inline <script> that the CloudFront policy
 * blocks) is gone; the wrapper passes the same value directly.
 */
import { render } from "@testing-library/react";
import { Toaster } from "../components/ui/sonner";

const seen: Record<string, unknown>[] = [];

jest.mock("sonner", () => ({
  Toaster: (props: Record<string, unknown>) => {
    seen.push(props);
    return null;
  },
}));

describe("sonner Toaster wrapper: props passed to sonner", () => {
  beforeEach(() => {
    seen.length = 0;
  });

  it('defaults to theme="system", what useTheme() returned with no provider', () => {
    render(<Toaster />);
    expect(seen[0].theme).toBe("system");
  });

  it("lets the caller override the theme", () => {
    render(<Toaster theme="dark" />);
    expect(seen[0].theme).toBe("dark");
  });

  it("keeps the toaster class and the popover colour variables", () => {
    render(<Toaster />);
    expect(seen[0].className).toBe("toaster group");
    expect(seen[0].style).toMatchObject({
      "--normal-bg": "var(--popover)",
      "--normal-text": "var(--popover-foreground)",
      "--normal-border": "var(--border)",
    });
  });
});
