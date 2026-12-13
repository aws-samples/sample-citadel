/**
 * deps.test.ts — CIT-786: what the cap-mail broker sends to SES, and how the
 * sender is read from the function's environment. SES is faked: no test makes
 * an AWS call.
 */
import { SendEmailCommand, SESv2Client } from "@aws-sdk/client-sesv2";
import { mockClient } from "aws-sdk-client-mock";
import { readMailSender, sendMail } from "../deps";

const sesMock = mockClient(SESv2Client);

beforeEach(() => {
  sesMock.reset();
  sesMock.on(SendEmailCommand).resolves({ MessageId: "ses-id-1" });
});

describe("sendMail", () => {
  test("sends one simple, text-only message and nothing else", async () => {
    const out = await sendMail({
      from: "noreply@mail.example.org",
      configurationSet: "citadel-cap-mail-dev",
      to: ["jane@example.com"],
      subject: "Hello",
      text: "Body",
    });
    expect(out).toEqual({ messageId: "ses-id-1" });
    const calls = sesMock.commandCalls(SendEmailCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0].input).toEqual({
      FromEmailAddress: "noreply@mail.example.org",
      Destination: { ToAddresses: ["jane@example.com"] },
      Content: {
        Simple: {
          Subject: { Data: "Hello", Charset: "UTF-8" },
          Body: { Text: { Data: "Body", Charset: "UTF-8" } },
        },
      },
      ConfigurationSetName: "citadel-cap-mail-dev",
    });
  });

  test("sets no raw content, template, attachment, reply-to, cc, bcc or feedback address", async () => {
    await sendMail({
      from: "noreply@mail.example.org",
      configurationSet: "citadel-cap-mail-dev",
      to: ["jane@example.com"],
      subject: "Hello",
      text: "Body",
    });
    const input = JSON.stringify(
      sesMock.commandCalls(SendEmailCommand)[0].args[0].input,
    );
    for (const key of [
      "Raw",
      "Template",
      "Attachments",
      "Headers",
      "ReplyToAddresses",
      "CcAddresses",
      "BccAddresses",
      "FeedbackForwardingEmailAddress",
      "ListManagementOptions",
      "EmailTags",
    ]) {
      expect(input).not.toContain(key);
    }
  });

  test("lets an SES error through, for the handler to turn into a 502", async () => {
    sesMock.on(SendEmailCommand).rejects(new Error("MessageRejected"));
    await expect(
      sendMail({
        from: "a@example.org",
        configurationSet: "c",
        to: ["jane@example.com"],
        subject: "s",
        text: "t",
      }),
    ).rejects.toThrow("MessageRejected");
  });
});

describe("readMailSender", () => {
  const env = (e: Record<string, string | undefined>) => e;

  test("is undefined when the sender is not configured", () => {
    expect(readMailSender(env({}))).toBeUndefined();
    expect(
      readMailSender(
        env({ CAP_MAIL_CONFIGURATION_SET: "citadel-cap-mail-dev" }),
      ),
    ).toBeUndefined();
    expect(
      readMailSender(env({ CAP_MAIL_FROM_ADDRESS: "noreply@example.org" })),
    ).toBeUndefined();
    expect(
      readMailSender(
        env({ CAP_MAIL_FROM_ADDRESS: "", CAP_MAIL_CONFIGURATION_SET: "x" }),
      ),
    ).toBeUndefined();
  });

  test("reads the address and the configuration set, with the domain in lower case", () => {
    expect(
      readMailSender(
        env({
          CAP_MAIL_FROM_ADDRESS: "Noreply@Example.ORG",
          CAP_MAIL_CONFIGURATION_SET: "citadel-cap-mail-dev",
        }),
      ),
    ).toEqual({
      from: "Noreply@example.org",
      configurationSet: "citadel-cap-mail-dev",
    });
  });

  test.each([
    ["a display name", "Citadel <noreply@example.org>"],
    ["CRLF and a header", "noreply@example.org\r\nBcc: x@evil.com"],
    ["a list", "a@example.org,b@example.org"],
  ])("is undefined for an address with %s", (_label, from) => {
    expect(
      readMailSender(
        env({ CAP_MAIL_FROM_ADDRESS: from, CAP_MAIL_CONFIGURATION_SET: "c" }),
      ),
    ).toBeUndefined();
  });

  test("is undefined for a configuration set name that is not a plain name", () => {
    expect(
      readMailSender(
        env({
          CAP_MAIL_FROM_ADDRESS: "noreply@example.org",
          CAP_MAIL_CONFIGURATION_SET: "a b",
        }),
      ),
    ).toBeUndefined();
  });
});
