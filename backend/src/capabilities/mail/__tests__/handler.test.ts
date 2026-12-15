/**
 * handler.test.ts — CIT-786: the cap-mail capability behind a fake sender.
 * Each refusal is shown to happen before the send: `send` is never called
 * unless every check has passed.
 */
import { type CapabilityContext } from "../../broker";
import {
  createMailHandler,
  MAIL_CAPABILITY,
  MAIL_LIMITS,
  type MailCapabilityDeps,
} from "../handler";

const SENDER = {
  from: "noreply@mail.example.org",
  configurationSet: "citadel-cap-mail-dev",
};

function ctx(config: Record<string, unknown>): CapabilityContext {
  return {
    capability: MAIL_CAPABILITY,
    integrationId: "0b6f3c1e-8f0e-4a39-9d52-3c1f6a7b9d10",
    orgId: "org-a",
    config: { lambdaArn: "x", ...config },
    requestId: "req-1",
  };
}

const ALLOWED = { allowedRecipientDomains: ["example.com"] };

function fakes(sender: MailCapabilityDeps["sender"]) {
  const send = jest.fn(async (_m: unknown) => ({ messageId: "msg-1" }));
  const deps: MailCapabilityDeps = { sender, send };
  return { deps, send };
}

const GOOD = { to: ["jane@example.com"], subject: "Hello", text: "Body" };

async function refused(
  config: Record<string, unknown>,
  request: Record<string, unknown>,
  sender: MailCapabilityDeps["sender"] | "none" = SENDER,
) {
  const { deps, send } = fakes(sender === "none" ? undefined : sender);
  let thrown: unknown;
  try {
    await createMailHandler(deps)(ctx(config), request);
  } catch (err) {
    thrown = err;
  }
  expect(send).not.toHaveBeenCalled();
  return thrown;
}

describe("a permitted message", () => {
  test("is sent from the configured sender and the configuration set, to the normalised recipients", async () => {
    const { deps, send } = fakes(SENDER);
    const out = await createMailHandler(deps)(ctx(ALLOWED), {
      to: ["Jane@EXAMPLE.com.", "Bob@example.com"],
      subject: "Hello",
      text: "Line 1\r\nLine 2\n\tindented",
    });
    expect(out).toEqual({ messageId: "msg-1" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      from: "noreply@mail.example.org",
      configurationSet: "citadel-cap-mail-dev",
      to: ["Jane@example.com", "Bob@example.com"],
      subject: "Hello",
      text: "Line 1\r\nLine 2\n\tindented",
    });
  });

  test("sends a recipient once when it is listed twice after normalisation", async () => {
    const { deps, send } = fakes(SENDER);
    await createMailHandler(deps)(ctx(ALLOWED), {
      ...GOOD,
      to: ["jane@example.com", "jane@EXAMPLE.COM."],
    });
    expect(send.mock.calls[0][0]).toMatchObject({ to: ["jane@example.com"] });
  });

  test("sends the ASCII form of an internationalised domain that the allowlist names in either form", async () => {
    const { deps, send } = fakes(SENDER);
    await createMailHandler(deps)(
      ctx({ allowedRecipientDomains: ["exämple.org"] }),
      { ...GOOD, to: ["x@xn--exmple-cua.org", "y@EXÄMPLE.org"] },
    );
    expect(send.mock.calls[0][0]).toMatchObject({
      to: ["x@xn--exmple-cua.org", "y@xn--exmple-cua.org"],
    });
  });

  test("a failure of the send is a 502 send_failed with nothing of the cause", async () => {
    const { deps, send } = fakes(SENDER);
    send.mockRejectedValue(
      Object.assign(new Error("secret detail"), { name: "MessageRejected" }),
    );
    await expect(
      createMailHandler(deps)(ctx(ALLOWED), GOOD),
    ).rejects.toMatchObject({ status: 502, code: "send_failed" });
  });
});

describe("a broker whose sender is not configured", () => {
  test("answers not_configured with a 503 before it reads the request, and sends nothing", async () => {
    for (const request of [GOOD, {}, { to: "nonsense" }]) {
      expect(await refused(ALLOWED, request, "none")).toMatchObject({
        status: 503,
        code: "not_configured",
      });
    }
  });
});

describe("the sender is never the agent's", () => {
  test.each([
    "from",
    "sender",
    "replyTo",
    "cc",
    "bcc",
    "headers",
    "attachments",
    "raw",
    "html",
    "configurationSet",
    "integrationId",
    "orgId",
  ])("the key %s is refused", async (key) => {
    expect(
      await refused(ALLOWED, { ...GOOD, [key]: "x@example.com" }),
    ).toMatchObject({
      status: 400,
      code: "invalid_request",
    });
  });
});

describe("recipients", () => {
  test("a domain that is not on the integration's allowlist is refused", async () => {
    expect(
      await refused(ALLOWED, {
        ...GOOD,
        to: ["jane@example.com", "x@evil.com"],
      }),
    ).toMatchObject({ status: 403, code: "recipient_domain_not_allowed" });
  });

  test("with no allowlist every domain is refused", async () => {
    for (const config of [{}, { allowedRecipientDomains: [] }]) {
      expect(await refused(config, GOOD)).toMatchObject({
        status: 403,
        code: "recipient_domain_not_allowed",
      });
    }
  });

  test("a subdomain of an allowed domain is not allowed", async () => {
    expect(
      await refused(ALLOWED, { ...GOOD, to: ["jane@mail.example.com"] }),
    ).toMatchObject({ status: 403, code: "recipient_domain_not_allowed" });
  });

  test("a parent domain of an allowed domain is not allowed", async () => {
    expect(
      await refused({ allowedRecipientDomains: ["mail.example.com"] }, GOOD),
    ).toMatchObject({ status: 403, code: "recipient_domain_not_allowed" });
  });

  test.each([
    ["a look-alike with a prefix", "jane@notexample.com"],
    ["a look-alike with a suffix", "jane@example.com.evil.com"],
    ["a second address in the local part", "jane@evil.com@example.com"],
    [
      "a quoted local part that names another domain",
      '"jane@evil.com"@example.com',
    ],
    ["a percent route", "jane%evil.com@example.com"],
    ["a display name", "Jane <jane@evil.com>"],
  ])("%s is refused", async (_label, address) => {
    const err = await refused(ALLOWED, { ...GOOD, to: [address] });
    expect(err).toMatchObject({ status: expect.any(Number) });
    expect(["invalid_recipient", "recipient_domain_not_allowed"]).toContain(
      (err as { code: string }).code,
    );
  });

  test("a malformed allowlist refuses the call", async () => {
    expect(
      await refused({ allowedRecipientDomains: ["*.example.com"] }, GOOD),
    ).toMatchObject({ status: 403, code: "recipient_policy_invalid" });
  });

  test("an entry of the allowlist written with a trailing dot or in capitals still matches", async () => {
    const { deps, send } = fakes(SENDER);
    await createMailHandler(deps)(
      ctx({ allowedRecipientDomains: ["EXAMPLE.com."] }),
      GOOD,
    );
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("an empty list, a non-list and a list over the cap are refused", async () => {
    const six = Array.from({ length: 6 }, (_, i) => `u${i}@example.com`);
    for (const to of [[], "jane@example.com", six, undefined, [1], [null]]) {
      expect(await refused(ALLOWED, { ...GOOD, to })).toMatchObject({
        status: 400,
      });
    }
  });

  test("five recipients are allowed, a sixth is not", async () => {
    const { deps, send } = fakes(SENDER);
    const five = Array.from({ length: 5 }, (_, i) => `u${i}@example.com`);
    await createMailHandler(deps)(ctx(ALLOWED), { ...GOOD, to: five });
    expect(send.mock.calls[0][0]).toMatchObject({ to: five });
    expect(
      await refused(ALLOWED, { ...GOOD, to: [...five, "u5@example.com"] }),
    ).toMatchObject({ status: 400, code: "too_many_recipients" });
  });

  test("the cap counts the recipients before they are merged", async () => {
    const same = Array.from({ length: 6 }, () => "jane@example.com");
    expect(await refused(ALLOWED, { ...GOOD, to: same })).toMatchObject({
      status: 400,
      code: "too_many_recipients",
    });
  });
});

describe("header fields", () => {
  test.each([
    ["CR", "Hi\rBcc: x@evil.com"],
    ["LF", "Hi\nBcc: x@evil.com"],
    ["CRLF", "Hi\r\nBcc: x@evil.com"],
    ["NUL", "Hi\u0000"],
    ["DEL", "Hi\u007f"],
    ["a C1 control", "Hi\u0085there"],
    ["a line separator", "Hi\u2028there"],
    ["a paragraph separator", "Hi\u2029there"],
    ["an empty subject", ""],
    ["a subject of 201 characters", "x".repeat(201)],
    ["a number", 5],
  ])("a subject with %s is refused", async (_label, subject) => {
    expect(await refused(ALLOWED, { ...GOOD, subject })).toMatchObject({
      status: 400,
      code: "invalid_subject",
    });
  });

  test.each([
    ["CR", "jane@example.com\r"],
    ["LF", "jane@example.com\n"],
    ["CRLF and a header", "jane@example.com\r\nBcc: x@evil.com"],
    ["LF in the local part", "ja\nne@example.com"],
  ])("a recipient with %s is refused", async (_label, address) => {
    expect(await refused(ALLOWED, { ...GOOD, to: [address] })).toMatchObject({
      status: 400,
      code: "invalid_recipient",
    });
  });

  test("a subject of 200 characters is accepted", async () => {
    const { deps, send } = fakes(SENDER);
    await createMailHandler(deps)(ctx(ALLOWED), {
      ...GOOD,
      subject: "x".repeat(200),
    });
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("the body", () => {
  test.each([
    ["an empty body", ""],
    ["a number", 5],
    ["a NUL byte", "a\u0000b"],
    ["a form feed", "a\u000cb"],
    ["more than 64 KiB", "x".repeat(64 * 1024 + 1)],
    ["more than 64 KiB in UTF-8 bytes", "é".repeat(33 * 1024)],
  ])("%s is refused", async (_label, text) => {
    expect(await refused(ALLOWED, { ...GOOD, text })).toMatchObject({
      status: 400,
      code: "invalid_body",
    });
  });

  test("64 KiB exactly is accepted", async () => {
    const { deps, send } = fakes(SENDER);
    await createMailHandler(deps)(ctx(ALLOWED), {
      ...GOOD,
      text: "x".repeat(64 * 1024),
    });
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("the caps set for the framework", () => {
  test("are a per-minute and a per-day count of messages, each message carrying at most five recipients", () => {
    expect(MAIL_LIMITS).toEqual({ perMinute: 10, perDay: 200 });
  });
});
