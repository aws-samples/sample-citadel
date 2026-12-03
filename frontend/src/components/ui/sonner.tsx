import { Toaster as Sonner, ToasterProps } from "sonner";

// The theme is "system" on purpose. This wrapper used to read it from
// next-themes' useTheme(), but no ThemeProvider was ever mounted, so the hook
// always returned its default, "system". next-themes also ships a component
// that renders an inline script element, which the CloudFront policy
// (`script-src 'self'`, no 'unsafe-inline') blocks, so the dependency is gone.
// A caller can still pass `theme` through the props.
const Toaster = ({ ...props }: ToasterProps) => {
  return (
    <Sonner
      theme="system"
      className="toaster group"
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
        } as React.CSSProperties
      }
      {...props}
    />
  );
};

export { Toaster };
