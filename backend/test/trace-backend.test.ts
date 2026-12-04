import { resolveTraceBackend } from "../lib/trace-backend";

describe("resolveTraceBackend", () => {
  test("defaults to xray when TRACE_BACKEND is unset", () => {
    expect(resolveTraceBackend({})).toBe("xray");
  });

  test("resolves the exact value spans to spans", () => {
    expect(resolveTraceBackend({ TRACE_BACKEND: "spans" })).toBe("spans");
  });

  test("resolves xray to xray", () => {
    expect(resolveTraceBackend({ TRACE_BACKEND: "xray" })).toBe("xray");
  });

  test.each(["", "SPANS", "span", " spans", "bogus"])(
    "resolves %j to xray, the same rule the handler applies at runtime",
    (value) => {
      expect(resolveTraceBackend({ TRACE_BACKEND: value })).toBe("xray");
    },
  );
});
