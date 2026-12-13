/**
 * addresses.test.ts — CIT-786: how the cap-mail broker reads an address and a
 * domain allowlist. Every address is parsed strictly and rewritten in the form
 * that is checked, so the text that is checked is the text that is sent.
 */
import {
  normalizeDomain,
  normalizeRecipient,
  parseAllowedDomains,
  parseSender,
} from "../addresses";
import { CapabilityError } from "../../broker";

describe("normalizeDomain", () => {
  test.each([
    ["example.com", "example.com"],
    ["EXAMPLE.Com", "example.com"],
    ["example.com.", "example.com"],
    ["Mail.Example.COM.", "mail.example.com"],
    ["exämple.com", "xn--exmple-cua.com"],
    ["xn--exmple-cua.com", "xn--exmple-cua.com"],
    ["ＥＸＡＭＰＬＥ．ＣＯＭ", "example.com"],
    ["example。com", "example.com"],
    ["exa\u00admple.com", "example.com"],
  ])("%s normalises to %s", (raw, expected) => {
    expect(normalizeDomain(raw)).toBe(expected);
  });

  test.each([
    ["an empty string", ""],
    ["a single label", "com"],
    ["two trailing dots", "example.com.."],
    ["a leading dot", ".example.com"],
    ["an empty label", "example..com"],
    ["an IPv4 literal", "127.0.0.1"],
    ["a decimal IPv4 host", "2130706433"],
    ["a hex IPv4 host", "0x7f.0.0.1"],
    ["an IPv6 literal", "[::1]"],
    ["a wildcard", "*.example.com"],
    ["an underscore", "ex_ample.com"],
    ["a space", "example .com"],
    ["a path", "example.com/evil.com"],
    ["a port", "example.com:25"],
    ["a user part", "evil.com@example.com"],
    ["a NUL byte", "example.com\u0000"],
    ["a CR", "example.com\r"],
    ["an LF", "example.com\n"],
    ["a label of 64 characters", `${"a".repeat(64)}.example.com`],
    ["a name over 253 characters", `${"a".repeat(60)}.`.repeat(5) + "com"],
    ["a non-string", 42],
    ["undefined", undefined],
  ])("%s is refused", (_label, raw) => {
    expect(normalizeDomain(raw)).toBeUndefined();
  });
});

describe("normalizeRecipient", () => {
  test("keeps the local part as written and rewrites the domain in ASCII lower case", () => {
    expect(normalizeRecipient("Jane.Doe+tag@EXÄMPLE.com.")).toEqual({
      address: "Jane.Doe+tag@xn--exmple-cua.com",
      local: "Jane.Doe+tag",
      domain: "xn--exmple-cua.com",
    });
  });

  test.each([
    ["no at sign", "jane.example.com"],
    ["two at signs", "jane@evil.com@example.com"],
    ["a display name", "Jane <jane@example.com>"],
    ["angle brackets", "<jane@example.com>"],
    ["a quoted local part", '"jane@evil.com"@example.com'],
    ["a comment", "jane(comment)@example.com"],
    ["a comma list", "a@example.com,b@evil.com"],
    ["a semicolon list", "a@example.com;b@evil.com"],
    ["a space", "jane doe@example.com"],
    ["a tab", "jane\t@example.com"],
    ["a percent route", "jane%evil.com@example.com"],
    ["a bang route", "evil.com!jane@example.com"],
    ["a slash", "jane/x@example.com"],
    ["a colon", "jane:x@example.com"],
    ["an empty local part", "@example.com"],
    ["an empty domain", "jane@"],
    ["a leading dot", ".jane@example.com"],
    ["a trailing dot in the local part", "jane.@example.com"],
    ["two dots in the local part", "ja..ne@example.com"],
    ["a local part of 65 characters", `${"a".repeat(65)}@example.com`],
    ["a non-ASCII local part", "jänë@example.com"],
    ["a CR", "jane@example.com\r"],
    ["an LF", "jane@example.com\n"],
    ["CRLF with a header", "jane@example.com\r\nBcc: x@evil.com"],
    ["a NUL byte", "jane\u0000@example.com"],
    ["an IP literal domain", "jane@[127.0.0.1]"],
    ["an IPv4 domain", "jane@127.0.0.1"],
    ["a non-string", 7],
    ["null", null],
  ])("refuses %s", (_label, raw) => {
    expect(normalizeRecipient(raw)).toBeUndefined();
  });

  test("refuses an address over 254 characters", () => {
    const local = "a".repeat(64);
    const domain = `${"b".repeat(60)}.`.repeat(3) + "example.com";
    expect(normalizeRecipient(`${local}@${domain}`)).toBeUndefined();
  });
});

describe("parseAllowedDomains", () => {
  test("is empty (deny everything) when nothing is configured", () => {
    expect(parseAllowedDomains({}).size).toBe(0);
    expect(parseAllowedDomains({ allowedRecipientDomains: [] }).size).toBe(0);
  });

  test("normalises every entry the way a recipient domain is", () => {
    const set = parseAllowedDomains({
      allowedRecipientDomains: [
        "Example.COM.",
        "exämple.org",
        "xn--exmple-cua.net",
      ],
    });
    expect([...set].sort()).toEqual([
      "example.com",
      "xn--exmple-cua.net",
      "xn--exmple-cua.org",
    ]);
  });

  test.each([
    ["a string instead of a list", "example.com"],
    ["an object", { "example.com": true }],
    ["a wildcard entry", ["*.example.com"]],
    ["a bare label", ["com"]],
    ["an address", ["jane@example.com"]],
    ["a non-string entry", [42]],
    ["one bad entry among good ones", ["example.com", "evil..com"]],
    [
      "more than 100 entries",
      Array.from({ length: 101 }, (_, i) => `d${i}.example.com`),
    ],
  ])("refuses the whole policy for %s", (_label, value) => {
    let thrown: unknown;
    try {
      parseAllowedDomains({ allowedRecipientDomains: value });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(CapabilityError);
    expect(thrown).toMatchObject({
      status: 403,
      code: "recipient_policy_invalid",
    });
  });

  test("ignores an inherited property", () => {
    const config = Object.create({ allowedRecipientDomains: ["evil.com"] });
    expect(parseAllowedDomains(config).size).toBe(0);
  });
});

describe("parseSender", () => {
  test("accepts one plain address and rewrites its domain", () => {
    expect(parseSender("Noreply@Example.COM")).toBe("Noreply@example.com");
  });

  test.each([
    ["empty", ""],
    ["a display name", "Citadel <noreply@example.com>"],
    ["CRLF", "noreply@example.com\r\nBcc: x@evil.com"],
    ["two addresses", "a@example.com,b@example.com"],
    ["not a string", undefined],
  ])("refuses %s", (_label, raw) => {
    expect(parseSender(raw)).toBeUndefined();
  });
});
